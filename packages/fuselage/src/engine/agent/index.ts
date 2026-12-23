// The agent engine: a turn is a loop over a conversation's rows. Each step claims the queued inputs
// (a steer joins at the next step and acts as its own sender), builds the context, makes one model request (60 s to its
// first byte, then the 20 s idle wall) and runs the tool calls it asks for as the actor. A turn ends on a reply with no tool calls, a confirmation
// card or a stop, or at the step cap; guards end it earlier when it makes no progress. An executed plan is checked by a verifier on the
// turn's own cached prefix; a sub-agent is a
// child conversation run under the delegating turn's `as`, never wider. Hosts drive `drain`; nothing here names a host.
// One process runs a workspace's turns, one a conversation (`drain`), as many conversations at once as there are. A
// claimed turn stands on a queued platform run, `agent.turn`: once its generation has closed, the next one starts it
// again at once, and `lease_turn` refuses what an older attempt still writes.
import { Port } from '@norbital-ai/host-api';
import { sha256_hex } from '@norbital-ai/store';
import {
	Clock,
	Config,
	ConfigProvider,
	Context,
	Effect,
	FiberSet,
	Layer,
	Option,
	PubSub,
	Redacted
} from 'effect';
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
	Bundler,
	Convert,
	Files,
	Geo,
	GuestIsolates,
	Http,
	Images,
	Logs,
	Mcp,
	Transport
} from '../ports.ts';
import { bindingsAt } from '../query/reader.ts';
import { Secrets, type SecretsShape } from '../secrets.ts';
import {
	AgentHost,
	Agents,
	Approvals,
	Automations,
	Callables,
	HostIdentity,
	Links,
	Live,
	Manifest,
	Reads,
	RunEnds,
	RunHandlers,
	Wake
} from '../services.ts';
import { attachmentsFor, file_attachments } from './attachments.ts';
import { makeCommit } from './commit.ts';
import { AgentDrains, type AgentConfig } from './config.ts';
import { makeConfirm } from './confirm.ts';
import { makeConversationCommands } from './conversation-commands.ts';
import { makeGuidePlanner } from './guide.ts';
import { makeAgentLifecycle } from './lifecycle.ts';
import type { McpHost } from './mcp.ts';
import { makeAgentStore } from './messages.ts';
import { modelCatalog } from './models.ts';
import { MessageQueue, messageQueue, SCHEDULED_RUN } from './queue.ts';
import { makeRunningTurns, type RunningTurns } from './running-turns.ts';
import { makeSystemTasks } from './system-tasks.ts';
import type { Validators } from './tools.ts';
import { makeAuthorityResolver, makeWorkspaceSkills } from './turn-context.ts';
import { makeTurnRunner } from './turn.ts';
import { TURN_RUN, TurnHandlers } from './turns.ts';

export { AgentDrains, type AgentEngine, type AgentHostConfig } from './config.ts';
export { AGENT_LIMITS } from './limits.ts';
export type { As } from './schema.ts';

export const agents = Effect.fn('Agents.make')(function* (config: AgentConfig) {
	const { engine, ai } = config,
		{ db, manifest } = engine,
		mcpPort = yield* Mcp,
		logs = yield* Logs,
		transport = Option.getOrUndefined(yield* Effect.serviceOption(Transport));
	const manifestHash = sha256_hex(JSON.stringify(manifest)),
		authorities = new Authorities(manifest, manifestHash, { cache: 'compiled' }),
		resolve = makeAuthorityResolver(config, authorities, db, engine.live.publish),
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
		commit = makeCommit({ db, publish: engine.live.publish, announce: engine.announce });
	const begin = (id: string): Effect.Effect<void> =>
		FiberSet.run(detached, turns.kick(id)).pipe(Effect.asVoid);
	const store = makeAgentStore({
		db,
		commit,
		announce: engine.announce,
		now,
		kick: begin,
		sms: transport?.sms !== false
	});
	const queue = yield* messageQueue({ db, commit, now, start: begin });
	const turns: RunningTurns = yield* makeRunningTurns({
		queue,
		run: (id, turn, options) => runTurn(id, turn, options),
		release: store.release,
		ended: (id, reply) =>
			Effect.andThen(
				lifecycle.reportUp(id, reply).pipe(Effect.ignoreCause({ log: 'Warn' })),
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

	// a turn running in any generation reads the stop at its next step; stopping it here tells its parent, once
	const stop = Effect.fn('Agents.stop')(function* (id: string) {
		const wasRunning = yield* store.stop(id);
		yield* turns.interrupt(id);
		if (wasRunning)
			yield* lifecycle.reportUp(id, null, true).pipe(Effect.ignoreCause({ log: 'Warn' }));
	});

	const runtime = {
		config,
		mcpPort,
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
		revise: queue.revise,
		restart: queue.restart,
		dequeue: queue.remove,
		reorder: queue.reorder,
		start: store.start,
		conversation: store.conversation,
		transcript: store.transcript,
		set_notify: store.set_notify,
		...makeConversationCommands({ db, commit, ai, store, queue, turns, begin }),
		task: yield* makeSystemTasks({ db, store, queue, begin }),
		drain,
		kick,
		stop,
		settled: turns.settled,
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

/** The MCP servers' secret names resolve through the workspace's sealed secrets, not the host process environment. */
const sealedMcp = (secrets: SecretsShape): McpHost => ({
	secret: (name) =>
		Config.option(Config.Redacted(name)).pipe(
			Effect.provideService(ConfigProvider.ConfigProvider, secrets.config),
			Effect.map((value) => Option.getOrUndefined(Option.map(value, Redacted.value))),
			Effect.mapError(Port.failure('mcp.configuration'))
		)
});

export const AgentsLive = Layer.effectContext(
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
			links = Option.getOrUndefined(yield* Effect.serviceOption(Links));
		const bulletin = host.nativeFeedback
			? workspaceBulletin(db, (yield* SecureRandom.SecureRandom).uuidV7(), notices)
			: undefined;
		const linkTyping =
			links === undefined
				? undefined
				: (integration: string, thread: string, on: boolean) =>
						links.typing(integration, thread, on).pipe(Effect.ignoreCause({ log: 'Warn' }));
		const api = yield* agents({
			...host,
			...(bulletin === undefined ? {} : { host_tools: bulletin.withFeedback(host.host_tools) }),
			mcp: host.mcp ?? sealedMcp(secrets),
			typing: host.typing ?? linkTyping,
			engine: {
				identity: Option.getOrUndefined(yield* Effect.serviceOption(HostIdentity)),
				manifest,
				db,
				live: yield* Live,
				ai,
				announce: wake.at,
				calls: yield* Callables,
				automations: yield* Automations,
				read: (yield* Reads).run,
				approvals: yield* Approvals,
				audit: audit.mode === 'disabled' ? undefined : audit,
				files,
				images,
				convert: yield* Convert,
				runEnds: yield* RunEnds,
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
			announce: wake.at,
			attachments: host.attachments ?? file_attachments(db, files, images),
			media: { files, images },
			geocoder: host.geocoder ?? (yield* Geo)
		});
		const turnHandlers = yield* TurnHandlers,
			runHandlers = yield* RunHandlers;
		yield* turnHandlers.register('Agent', api.drain);
		yield* turnHandlers.tasks(api.task);
		const handlers = {
			[TURN_RUN]: (input: Json) =>
				api.turnRun(input, (conversation, envoy) =>
					turnHandlers.drain(conversation, envoy ? 'Envoy' : 'Agent')
				),
			[SCHEDULED_RUN]: api.queue.due
		};
		yield* runHandlers.register(handlers, {
			[TURN_RUN]: { attempts: 3, backoff: '10s' },
			[SCHEDULED_RUN]: { attempts: 3, backoff: '10s' }
		});
		return Context.make(Agents, { ...api, handlers }).pipe(
			Context.add(AgentDrains, { drain: api.drain }),
			Context.add(MessageQueue, api.queue)
		);
	})
);
