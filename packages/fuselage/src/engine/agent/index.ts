// The agent engine: a turn is a loop over a conversation's rows. Each step claims the queued inputs
// (a steer joins at the next step and acts as its own sender), builds the context, makes one model request (60 s to its
// first byte, then the 20 s idle wall) and runs the tool calls it asks for as the actor. A turn ends on a reply with no tool calls, a confirmation
// card or a stop. It takes as many steps as the work needs: only a spend limit, or guards once it makes no progress, end
// it earlier. An executed plan is checked by a verifier on the turn's own cached prefix; a sub-agent is a
// child conversation run under the delegating turn's `as`, never wider. Hosts drive `drain`; nothing here names a host.
// One process runs a workspace's turns, one a conversation (`drain`), as many conversations at once as there are. A
// claimed turn stands on a queued platform run, `agent.turn`: once its generation has closed, the next one starts it
// again at once, and `lease_turn` refuses what an older attempt still writes.
import { sha256_hex } from '@norbital-ai/store';
import { Clock, Effect, FiberSet, Layer, Option, PubSub } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { Json } from '../../decl/values.ts';
import { Audit } from '../audit.ts';
import { workspaceBulletin } from '../bulletin.ts';
import { TenantDb } from '../db/tenant-db.ts';
import { Authorities } from '../identity/actor.ts';
import { credentials } from '../integrations/credentials.ts';
import { WorkspaceNotices } from '../notifications/workspace.ts';
import { makeParking } from '../parking.ts';
import {
	Ai,
	Browser,
	Bundler,
	Convert,
	Files,
	Geo,
	GuestIsolates,
	Http,
	Images,
	Drivers,
	Logs,
	Transport,
	WebRead
} from '../ports.ts';
import { bindingsAt } from '../query/reader.ts';
import { Secrets } from '../secrets.ts';
import {
	AgentHost,
	Agents,
	Approvals,
	Automations,
	Callables,
	Facilities,
	HostIdentity,
	Live,
	Manifest,
	Reads,
	RunEnds,
	RunHandlers,
	Turns,
	Wake
} from '../services.ts';
import { attachmentsFor, file_attachments } from './attachments.ts';
import { makeCommit } from './commit.ts';
import type { AgentConfig } from './config.ts';
import { makeConfirm } from './confirm.ts';
import { makeConversationCommands } from './conversation-commands.ts';
import { makeGuidePlanner } from './guide.ts';
import { makeAgentLifecycle } from './lifecycle.ts';
import { makeAgentStore } from './messages.ts';
import { modelCatalog } from './models.ts';
import { messageQueue, SCHEDULED_RUN } from './queue.ts';
import { makeRunningTurns, type RunningTurns } from './running-turns.ts';
import { makeSystemTasks } from './system-tasks.ts';
import type { Validators } from './tools.ts';
import { makeAuthorityResolver, makeWorkspaceSkills } from './turn-context.ts';
import { makeTurnRunner } from './turn.ts';
import { TURN_RUN, viaOf } from './turns.ts';

export type { AgentEngine, AgentHostConfig } from './config.ts';
export type { As } from './schema.ts';

export const agents = Effect.fn('Agents.make')(function* (config: AgentConfig) {
	const { engine, ai } = config,
		{ db, manifest } = engine,
		drivers = yield* Drivers,
		logs = yield* Logs,
		dispatch = yield* Turns,
		transport = Option.getOrUndefined(yield* Effect.serviceOption(Transport));
	const manifestHash = sha256_hex(JSON.stringify(manifest)),
		authorities = new Authorities(manifest, manifestHash, { cache: 'compiled' }),
		resolve = makeAuthorityResolver(authorities, db, engine.live.publish),
		workspaceSkills = makeWorkspaceSkills(manifest, config.skill_files);
	/** Sub-agent runs and the parent turns their reports start: detached from any one turn, ended with the service. */
	const detached = yield* FiberSet.make<unknown, never>();
	// a parent's id per finished sub-agent; a subscriber past this many unread drops the oldest, and re-reads the table
	const reports = yield* PubSub.sliding<string>(256);
	/** Runs a live turn job watches here (`runJob`): their ends reach the agent through it, the rest through `runsEnded`. */
	const watched = new Set<string>();
	/** The conversations inside a step: a planned close waits for none, and holds each turn at its next step. */
	const stepping = makeParking();
	/** The ingests this engine runs (`ToolContext.reading`) and its raw-schema validators: the engine's, never the process's. */
	const reading = new Set<string>();
	const validators: Validators = new WeakMap();

	const now = config.bindings.pipe(Effect.map((bindings) => bindings.now)),
		commit = makeCommit({ db, publish: engine.live.publish, announce: engine.wake.at });
	const begin = (id: string): Effect.Effect<void> =>
		FiberSet.run(detached, turns.kick(id)).pipe(Effect.asVoid);
	const store = makeAgentStore({
		db,
		commit,
		announce: engine.wake.at,
		now,
		kick: begin,
		manifest: engine.manifest,
		sms: transport?.sms !== false
	});
	const queue = yield* messageQueue({ db, commit, now, start: begin });
	const turns: RunningTurns = yield* makeRunningTurns({
		queue,
		run: (id, turn, options) => runTurn(id, turn, options),
		attend: (id) =>
			Effect.flatMap(store.conversation(id), (conv) => dispatch.drain(id, viaOf(conv))),
		release: store.release,
		ended: (id, reply, left) =>
			Effect.andThen(
				lifecycle.reportUp(id, reply, left).pipe(Effect.ignoreCause({ log: 'Warn' })),
				lifecycle.notifyDone(id, reply).pipe(Effect.ignoreCause({ log: 'Warn' }))
			),
		count: (running) => config.turns?.(running)
	});
	const { drain, kick, turning } = turns;
	const lifecycle = makeAgentLifecycle({
		config,
		store,
		detached,
		watched,
		reports,
		turning,
		kick,
		drain
	});

	// a turn running in any generation reads the stop at its next step; stopping it here tells its parent, once. One that
	// had settled its conversation tells of its own end, and is left to
	const stop = Effect.fn('Agents.stop')(function* (id: string) {
		if (!(yield* store.stop(id))) return;
		yield* turns.interrupt(id);
		yield* lifecycle.reportUp(id, null, 'stopped').pipe(Effect.ignoreCause({ log: 'Warn' }));
	});

	const runtime = {
		config,
		drivers,
		logs,
		workspaceSkills,
		resolve,
		store,
		queue,
		detached,
		watched,
		reading,
		validators,
		reports,
		steer: lifecycle.steer,
		kick,
		drain,
		stop
	};
	const runTurn = makeTurnRunner({ ...runtime, manifestHash, stepping });

	db.owe(lifecycle.resumeSettled);
	db.owe(store.jobsDied);
	db.owe(lifecycle.runJobsDied);
	if (engine.runEnds !== undefined) {
		const ends = yield* PubSub.subscribe(engine.runEnds);
		const heard = PubSub.take(ends).pipe(
			Effect.flatMap((ids) => lifecycle.runsEnded(ids).pipe(Effect.ignoreCause({ log: 'Warn' })))
		);
		yield* FiberSet.run(detached, Effect.forever(heard));
	}
	return {
		queue,
		post: queue.post,
		schedule: queue.schedule,
		revise: queue.revise,
		restart: queue.restart,
		dequeue: queue.remove,
		reorder: queue.reorder,
		start: store.start,
		transcript: store.transcript,
		set_notify: store.set_notify,
		...makeConversationCommands({ db, commit, ai, store, queue, turns, begin }),
		task: yield* makeSystemTasks({ db, store, queue, begin }),
		drain,
		kick,
		stop,
		park: stepping.park,
		gaveUp: lifecycle.gaveUp,
		turnRun: lifecycle.turnRun,
		attachments: (member: string, refs: readonly Json[]) => attachmentsFor(db, member, refs),
		confirm: makeConfirm(runtime),
		/** Multi-turn metered inference with read-only workspace tools for a member's workspace walkthrough. */
		guide: makeGuidePlanner(config, workspaceSkills),
		models: modelCatalog(ai)
	};
});

export const AgentsLive = Layer.effect(
	Agents,
	Effect.gen(function* () {
		const manifest = yield* Manifest,
			db = yield* TenantDb,
			host = yield* AgentHost,
			ai = yield* Ai,
			files = yield* Files,
			images = yield* Images,
			audit = yield* Audit,
			wake = yield* Wake,
			secrets = yield* Secrets,
			notices = yield* WorkspaceNotices,
			drivers = yield* Drivers;
		const bulletin = host.nativeFeedback
			? workspaceBulletin(db, (yield* SecureRandom.SecureRandom).uuidV7(), notices)
			: undefined;
		const api = yield* agents({
			...host,
			...(bulletin === undefined ? {} : { host_tools: bulletin.withFeedback(host.host_tools) }),
			typing: (integration, thread, on) =>
				drivers.typing(integration, thread, on).pipe(Effect.ignoreCause({ log: 'Warn' })),
			engine: {
				identity: yield* HostIdentity,
				manifest,
				db,
				live: yield* Live,
				ai,
				wake,
				calls: yield* Callables,
				automations: yield* Automations,
				read: (yield* Reads).run,
				approvals: yield* Approvals,
				audit: audit.mode === 'disabled' ? undefined : audit,
				files,
				images,
				convert: yield* Convert,
				facilities: yield* Facilities,
				web: yield* WebRead,
				geo: yield* Geo,
				browser: yield* Browser,
				drivers,
				runEnds: yield* RunEnds,
				stopRun: (yield* RunHandlers).stop,
				guest: yield* GuestIsolates,
				http: yield* Http,
				credentials: yield* credentials(db, secrets),
				onAiSpend: notices.spending,
				bulletinEnded: bulletin?.taskEnded,
				bundler: Option.getOrUndefined(yield* Effect.serviceOption(Bundler))
			},
			ai,
			bindings: Clock.currentTimeMillis.pipe(
				Effect.map((now) => bindingsAt(now, manifest.workspace.tz))
			),
			attachments: file_attachments(db, files, images)
		});
		const turns = yield* Turns,
			runHandlers = yield* RunHandlers;
		yield* turns.register('Agent', api.drain);
		yield* turns.on_task(api.task);
		yield* runHandlers.register(
			{
				[TURN_RUN]: (input: Json) => api.turnRun(input, turns.drain),
				[SCHEDULED_RUN]: api.queue.due
			},
			{
				[TURN_RUN]: { attempts: 3, backoff: '10s' },
				[SCHEDULED_RUN]: { attempts: 3, backoff: '10s' }
			}
		);
		return api;
	})
);
