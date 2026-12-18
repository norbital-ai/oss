// Cross-turn lifecycle: late job steering, sub-agent reporting, turn-run scheduling, run-end propagation and restart recovery.
import { Port, type TaskEnd } from '@norbital-ai/host-api';
import { Effect, FiberSet, PubSub, Schema } from 'effect';
import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { LocalizedMessagePayload, NoticeI18n } from '../../protocol/schema.ts';
import { CapturedResult, capturePiece, nativeCommit } from '../db/captured.ts';
import { sql } from '../db/sql.ts';
import type { EngineError } from '../errors.ts';
import { noticePiece } from '../notifications/queue.ts';
import { next_due } from '../runs/queue.ts';
import { Chain } from '../write/sql.ts';
import type { AgentStore } from './messages.ts';
import { TASK, type As, type MessageRow } from './schema.ts';
import { FIXED, TurnInput, type AgentConfig, type DrainOptions } from './shared.ts';
import type { JobLine } from './tools/jobs.ts';
import { enqueueTurn, TURN_RUN } from './turns.ts';

export type LifecycleDeps = {
	readonly config: AgentConfig;
	readonly store: AgentStore;
	readonly detached: FiberSet.FiberSet<unknown, never>;
	readonly watched: Set<string>;
	readonly reports: PubSub.PubSub<string>;
	readonly kick: (id: string) => Effect.Effect<void>;
	readonly drain: (
		id: string,
		options?: DrainOptions
	) => Effect.Effect<{ ran: boolean; reply: MessageRow | null }, EngineError>;
};

export const makeAgentLifecycle = (deps: LifecycleDeps) => {
	const { config, store, detached, watched, reports, kick, drain } = deps;
	const e = config.engine,
		db = e.db;

	const steer = (conversation: string, as: As | null, lines: readonly JobLine[]) =>
		Effect.gen(function* () {
			for (const line of lines) yield* store.queuedNote(conversation, as, line.text, line.meta);
			yield* FiberSet.run(detached, kick(conversation));
		}).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);

	/**
	 * Report interrupted confirmations once. A crash can leave the claim with no receipt, while a graceful
	 * interruption records the same unknown outcome before shutdown. Never submit the saved call on startup.
	 */
	const resumeSettled = Effect.gen(function* () {
		const rows = yield* store.changed(
			sql(
				`UPDATE sys_message m SET state = NULL, content = content ||
					jsonb_build_object('resumed', true, 'result', jsonb_build_object('error', $1::text))
				WHERE m.role = 'tool' AND m.copied_from IS NULL AND m.meta->>'tag' = 'confirm' AND NOT m.content ? 'resumed'
				AND (m.state = 'approved' OR (m.state IS NULL AND m.content->'result'->>'error' = $1))
				AND NOT EXISTS (SELECT 1 FROM sys_message a WHERE a.conversation = m.conversation AND a.seq > m.seq AND a.role = 'assistant')`,
				FIXED.unreported
			)
		);
		for (const id of new Set(rows.map((r) => r.conversation)))
			yield* FiberSet.run(
				detached,
				drain(id, { force: true }).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
			);
	}).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);

	/**
	 * A system agent's task ended: its starter is told once through the host (`task_ended`).
	 * A sub-agent's turn ended (its answer, a question for its parent, a failure or a stop): its report lands in the parent
	 * conversation as a queued input from the same sender, which a running parent turn claims at its next step and an idle
	 * parent runs a turn on. The sub-agent runs detached, so the parent can answer the person and finish meanwhile. A stop
	 * is reported by whoever stopped the turn (`stopped`), wherever the turn ran; the stopped turn's own end says nothing.
	 */
	const reportUp = Effect.fn('Agents.reportUp')(function* (
		child: string,
		reply: MessageRow | null,
		stopped: boolean = false
	) {
		const conv = yield* store.conversation(child);
		if (
			(conv.parent === null && conv.kind !== TASK) ||
			conv.status === 'running' ||
			(conv.status === 'stopped') !== stopped
		)
			return;
		const rows = yield* store.transcript(child);
		const task = rows.find((r) => r.role === 'user');
		const pendingConfirm = rows.findLast((r) => r.role === 'tool' && r.state === 'confirm');
		const asked = reply?.meta?.tag === 'reply' && reply.meta.asked === true;
		// OpenCode's background `task` states; a question, confirmation pause, and a stop are ours. A turn that left no reply failed.
		const state: TaskEnd['state'] = stopped
			? 'cancelled'
			: pendingConfirm !== undefined
				? 'confirm'
				: asked
					? 'question'
					: reply === null || reply.meta?.tag === 'failed'
						? 'error'
						: 'completed';
		if (conv.parent === null) {
			// a system agent's task has no parent conversation: its starter hears the end through the host
			const ended = config.task_ended,
				as = task?.as;
			if (as == null || !('run' in as)) return;
			const confirmLabel =
				pendingConfirm !== undefined && pendingConfirm.meta?.tag === 'confirm'
					? (pendingConfirm.meta.inner?.name ?? pendingConfirm.meta.call.name)
					: '';
			const end = {
				run: as.run,
				conversation: child,
				state,
				text: pendingConfirm !== undefined ? confirmLabel : (reply?.text ?? '')
			};
			if (e.bulletinEnded && (yield* e.bulletinEnded(end))) return;
			if (ended === undefined) return;
			return yield* Port.attempt('agent.task_ended', () => ended(end));
		}
		const summary = {
			cancelled: 'Background task cancelled',
			confirm: 'Background task awaits approval',
			question: 'Background task asks you',
			error: 'Background task failed',
			completed: 'Background task completed'
		}[state];
		const tag = state === 'error' ? 'task_error' : 'task_result';
		const text = [
			`<task id="${child}" state="${state}">`,
			`<summary>${summary}: ${conv.title ?? ''}</summary>`,
			`<${tag}>`,
			reply?.text ?? '',
			`</${tag}>`,
			'</task>'
		].join('\n');
		yield* store.insert({
			conversation: conv.parent,
			role: 'user',
			content: { text },
			text,
			state: 'queued',
			mode: 'agent',
			as: task?.as ?? null,
			author: 'sub-agent',
			meta: { tag: 'report', conversation: child, ...(asked ? { asked: true as const } : {}) }
		});
		yield* PubSub.publish(reports, conv.parent);
		yield* FiberSet.run(detached, kick(conv.parent));
	});

	const summarizeText = (value: string | null | undefined, max = 240): string => {
		if (value == null) return '';
		// a notice is plain text: a reply's markdown marks go, a link keeps its words
		const clean = value
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
			.replace(/^\s*#{1,6}\s+|\*\*|__|~~|`/gm, '')
			.replace(/\s+/g, ' ')
			.trim();
		return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
	};

	/**
	 * When an in-app Norbius turn settles (reply, question, confirmation card, held approval, or failure) and nothing it
	 * started still works (a job's record, a run it started or one those scheduled to start at once), consumes any
	 * subscription on `fus_conversation_notify` and queues the member's transactional email and/or SMS + inbox
	 * notification with a direct `/?agent=<id>` deep link. Work still going keeps it: the turn its end wakes sends it.
	 */
	const notifyDone = Effect.fn('Agents.notifyDone')(function* (
		conversationId: string,
		reply: MessageRow | null
	) {
		const consumed = yield* db.returning(
			Schema.Struct({
				member: Schema.String,
				channel: Schema.Literals(['email', 'sms']),
				title: Schema.NullOr(Schema.String)
			}),
			{
				text: `DELETE FROM fus_conversation_notify n
USING sys_conversation c
WHERE n.conversation = c.id
	AND c.id = $1
	AND c.status = 'idle'
	AND c.integration IS NULL
	AND c.parent IS NULL
	AND NOT EXISTS (SELECT 1 FROM sys_message j WHERE j.conversation IS NULL AND j.state = 'job' AND j.content->>'conversation' = c.id)
	AND NOT EXISTS (
		WITH RECURSIVE up AS (
			SELECT r.id::text AS id, r.trigger FROM sys_run r
			WHERE r.state = 'running' OR (r.state = 'queued' AND (r.attempts > 0 OR r.due_at <= $2::timestamptz))
			UNION
			SELECT p.id::text, p.trigger FROM sys_run p JOIN up ON p.id::text = up.trigger->'by'->>'run'
		)
		SELECT 1 FROM up WHERE up.trigger->'agent'->>'conversation' = c.id
	)
RETURNING n.member, n.channel, c.title`,
				params: [conversationId, (yield* config.bindings).now]
			}
		);
		if (consumed.length === 0) return;
		const [pendingConfirm, latest] = yield* Effect.all([
			db.rows(Schema.Struct({ name: Schema.NullOr(Schema.String) }), {
				text: `SELECT content->>'name' AS name FROM sys_message
WHERE conversation = $1 AND role = 'tool' AND state = 'confirm'
ORDER BY seq DESC LIMIT 1`,
				params: [conversationId]
			}),
			reply !== null
				? Effect.succeed(reply)
				: store.transcript(conversationId).pipe(
						Effect.map((rows) =>
							rows.findLast(
								(r) => r.role === 'assistant' && (r.meta?.tag === 'reply' || r.meta?.tag === 'failed')
							) ?? null
						)
					)
		]);
		const convTitle = consumed[0]?.title || null;
		const titleSuffix = convTitle ? ` · ${convTitle}` : '';
		const hasApprovalReceipt =
			latest?.meta?.tag === 'reply' &&
			(latest.meta.receipts ?? []).some((receipt) => receipt.outcome === 'pending_approval');
		const asked = latest?.meta?.tag === 'reply' && latest.meta.asked === true;
		const failed = latest === null || latest.meta?.tag === 'failed';
		const titlePayload = (base: string): LocalizedMessagePayload =>
			convTitle === null
				? { key: base }
				: { key: `${base} · {title}`, values: { title: convTitle } };
		let title: string;
		let body: string;
		let titleI18n: LocalizedMessagePayload;
		let bodyI18n: LocalizedMessagePayload | undefined;
		if (pendingConfirm.length > 0) {
			title = `Norbius needs your confirmation${titleSuffix}`;
			body = 'Norbius paused and is waiting for your confirmation to continue.';
			titleI18n = titlePayload('Norbius needs your confirmation');
			bodyI18n = { key: body };
		} else if (hasApprovalReceipt) {
			title = `Norbius needs approval${titleSuffix}`;
			titleI18n = titlePayload('Norbius needs approval');
			const summarized = summarizeText(latest?.text);
			if (summarized) body = summarized;
			else {
				body = 'A change proposed by Norbius is awaiting approval.';
				bodyI18n = { key: body };
			}
		} else if (asked) {
			title = `Norbius has a question${titleSuffix}`;
			titleI18n = titlePayload('Norbius has a question');
			const q =
				latest.meta?.tag === 'reply' && latest.meta.question !== undefined
					? latest.meta.question.question
					: latest.text;
			const summarized = summarizeText(q);
			if (summarized) body = summarized;
			else {
				body = 'Norbius is waiting for your reply.';
				bodyI18n = { key: body };
			}
		} else if (failed) {
			title = `Norbius ran into a problem${titleSuffix}`;
			titleI18n = titlePayload('Norbius ran into a problem');
			const summarized = summarizeText(latest?.text);
			if (summarized) body = summarized;
			else {
				body = 'The run could not be completed.';
				bodyI18n = { key: body };
			}
		} else {
			title = `Norbius finished${titleSuffix}`;
			titleI18n = titlePayload('Norbius finished');
			const summarized = summarizeText(latest.text);
			if (summarized) body = summarized;
			else {
				body = 'Your request is complete.';
				bodyI18n = { key: body };
			}
		}
		const now = (yield* config.bindings).now;
		const suffix = latest?.id ?? now;
		const link = { path: `/?agent=${encodeURIComponent(conversationId)}`, label: 'Open conversation' };
		const i18n: NoticeI18n = {
			title: titleI18n,
			...(bodyI18n === undefined ? {} : { body: bodyI18n }),
			label: { key: 'Open conversation' }
		};
		const chain = new Chain();
		const rows = consumed.map(({ member, channel }) => ({
			id: `agent-done:${conversationId}:${suffix}:${member}`,
			member,
			channel,
			once: `agent-done:${conversationId}:${suffix}:${member}`
		}));
		noticePiece(
			chain,
			'agent_done',
			`INSERT INTO sys_notification (id, recipient, member, title, body, link, once, attachments, at)
SELECT r.id,
	jsonb_build_object('channel', 'inbox', 'recipients', jsonb_build_array(jsonb_build_object('user', r.member)),
		'email', r.channel = 'email', 'sms', r.channel = 'sms', 'i18n', ${chain.p(i18n)}::jsonb),
	r.member, ${chain.p(title)}, ${chain.p(body)}, ${chain.p(link)}::jsonb, r.once, '[]'::jsonb, ${chain.p(now)}::timestamptz
FROM jsonb_to_recordset(${chain.p(rows)}::jsonb) AS r(id text, member text, channel text, once text)
ON CONFLICT (once) DO NOTHING`
		);
		capturePiece(
			chain,
			'agent_done_conv',
			'sys_conversation',
			`UPDATE sys_conversation SET updated_at = ${chain.p(now)}::timestamptz WHERE id = ${chain.p(conversationId)}`
		);
		const committed = yield* nativeCommit(
			db.write,
			e.live.publish,
			chain,
			Schema.Struct({ ...CapturedResult.fields, due: Schema.NullOr(Schema.String) }),
			`${next_due(chain)}::text AS due`
		);
		if (committed.due !== null) yield* config.announce?.(committed.due) ?? Effect.void;
	});

	/** Turns that died with their host: each says so, and a sub-agent's parent hears it. */
	const gaveUp = (conversations: readonly string[]) =>
		Effect.forEach(
			conversations,
			(conversation) =>
				Effect.gen(function* () {
					const row = yield* store.insert({
						conversation,
						role: 'assistant',
						content: { text: FIXED.unreported, toolCalls: [] },
						text: FIXED.unreported,
						meta: { tag: 'failed', code: 'gaveUp' }
					});
					yield* reportUp(conversation, row).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore
					);
					yield* notifyDone(conversation, row).pipe(
						Effect.tapCause(Effect.logWarning),
						Effect.ignore
					);
				}),
			{ discard: true }
		);

	/**
	 * A run an in-app agent started ended where no turn of this process watches it (its watcher died with its host, or
	 * another generation ran it): one queued note in its conversation, once per run, which wakes it. A failed turn run
	 * (its third lost lease) whose turn's lease lapsed releases that turn and reports it now, not at the next boot.
	 */
	const runsEnded = Effect.fn('Agents.runsEnded')(function* (ids: readonly string[]) {
		const unwatched = ids.filter((id) => !watched.delete(id));
		if (unwatched.length === 0) return;
		const ended = yield* db.rows(
			Schema.Struct({
				id: Schema.String,
				automation: Schema.String,
				state: Schema.String,
				error: Schema.NullOr(Schema.String),
				conversation: Schema.String
			}),
			sql(
				`SELECT r.id::text AS id, r.automation, r.state, r.error->>'message' AS error,
				coalesce(r.trigger->'agent'->>'conversation', r.input->>'conversation') AS conversation
				FROM sys_run r WHERE r.id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) AND r.state NOT IN ('queued', 'running')
				AND ((r.trigger->'agent'->>'conversation' IS NOT NULL
				AND NOT EXISTS (SELECT 1 FROM sys_message m WHERE m.conversation = r.trigger->'agent'->>'conversation' AND m.meta->>'run' = r.id::text))
				OR (r.automation = '${TURN_RUN}' AND r.state = 'failed'))`,
				JSON.stringify(unwatched)
			)
		);
		const turns = ended.filter((run) => run.automation === TURN_RUN);
		if (turns.length > 0) {
			const released = yield* store.convChanged(
				sql(
					`UPDATE sys_conversation AS c SET status = 'idle', lease_until = NULL, revision = revision + 1, updated_at = now()
				WHERE c.status = 'running' AND (c.lease_until IS NULL OR c.lease_until < $2::timestamptz) AND c.id IN (SELECT jsonb_array_elements_text($1::jsonb))`,
					JSON.stringify(turns.map((run) => run.conversation)),
					(yield* config.bindings).now
				)
			);
			yield* gaveUp(released.flatMap((row) => (typeof row['id'] === 'string' ? [row['id']] : [])));
		}
		for (const run of ended) {
			if (run.automation === TURN_RUN) continue;
			const text = `[run ${run.id} ${run.state}] automation ${run.automation}${run.error === null ? '' : `: ${run.error}`}`;
			yield* store.insert({
				conversation: run.conversation,
				role: 'system',
				content: { text },
				text,
				state: 'queued',
				mode: 'agent',
				meta: { tag: 'note', run: run.id }
			});
			yield* FiberSet.run(detached, kick(run.conversation));
		}
	});

	const turnRun = Effect.fn('Agents.turnRun')(function* (
		input: Json,
		run: (conversation: string, envoy: boolean) => Effect.Effect<{ ran: boolean }, EngineError>
	) {
		const { conversation: id } = yield* Schema.decodeUnknownEffect(TurnInput, {
			onExcessProperty: 'error'
		})(input).pipe(
			Effect.mapError((error) =>
				FuselageError.make(
					'invalid_input',
					'decode',
					'An agent turn needs a conversation id.',
					error
				)
			)
		);
		const conv = yield* store.maybeConversation(id);
		if (conv === null) return { conversation: id, gone: true };
		if ((yield* run(id, conv.envoy !== null && conv.integration !== null)).ran)
			return { conversation: id, ran: true };
		const [lease] = yield* db.read([
			sql(
				`SELECT (extract(epoch FROM lease_until) * 1000)::float8 AS until FROM sys_conversation WHERE id = $1 AND status = 'running'`,
				id
			)
		]);
		const live = lease?.rows[0];
		if (live === undefined) return { conversation: id, ran: false };
		const due = new Date(
			Math.max(Number(live['until']), Date.parse((yield* config.bindings).now)) + 1000
		).toISOString();
		const chain = new Chain();
		enqueueTurn(chain, id, due);
		const queued = yield* nativeCommit(
			db.write,
			e.live.publish,
			chain,
			Schema.Struct({ ...CapturedResult.fields, due: Schema.NullOr(Schema.String) }),
			`${next_due(chain)}::text AS due`
		);
		if (queued.due !== null) yield* config.announce?.(queued.due) ?? Effect.void;
		return { conversation: id, deferred: due };
	});

	return {
		steer,
		resumeSettled,
		reportUp,
		notifyDone,
		gaveUp,
		runsEnded,
		turnRun
	};
};
