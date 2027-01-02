import { connectionChanges } from '../integrations/instances.ts';
import { actor_id, actor_ref, visitorsWork } from '../access/actor.ts';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
// Generated-verb batches and queued run starts are reachable only by policy. A batch plans guarded generated verbs and
// commits their writes in one statement under its idempotency key. A start queues runs without executing them.
import {
	Array as EffectArray,
	Cause,
	Effect,
	Exit,
	Layer,
	Option,
	Predicate,
	Result,
	Schema
} from 'effect';

import { audited, auditContext } from '../audit-operation.ts';
import { Audit } from '../audit.ts';
import { TenantDb, type TenantDbShape } from '../db/tenant-db.ts';
import { CapturedResult, nativeCommit } from '../db/captured.ts';
import { storedRow } from '../db/stored.ts';
import { DbError, type Lock } from '@norbital-ai/host-api';
import { deliverEmailChange } from '../identity/members.ts';
import type { IdentityHost } from '../identity/session.ts';
import {
	Callables,
	Guest,
	HostIdentity,
	Live,
	Manifest,
	Reads,
	Wake,
	type CallerContext,
	type InvocationEvents,
	type CallResult,
	type StartRequest,
	type SyncControlRequest,
	type AutomationRequest,
	type PlannedCommit,
	type ReadsShape,
	type CallablesShape,
	type ShapeOf,
	acts_json
} from '../services.ts';
import { invocationEvents } from '../log.ts';
import { Drivers, Logs } from '../ports.ts';
import { holderOf, writerOf } from '../runs/queue.ts';
import { disabledAutomations } from '../runs/disabled.ts';
import { due_at as roundedDueAt } from '../runs/time.ts';
import { approval_hook } from '../approvals/approvals.ts';
import { FileSyncInput, fileSyncAdmits } from '../sync/file.ts';
import { WriteOutcome as importedOutcome } from '../../protocol/schema.ts';
import { replayOnce } from '../write/replay.ts';
import type { Json } from '../../decl/values.ts';
import {
	LIMITS,
	utf8Bytes,
	type Authority,
	type EngineActor,
	type NativeWriteConflict,
	type Outcome,
	type RowData,
	type RunTrigger
} from '../contracts.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { RATE_LIMITED } from '../../protocol/wire.ts';
import { RateLimits } from '../access/limits.ts';
import { parse_rate, type Charge } from '../access/rate.ts';
import { catalog_of } from '../access/pred.ts';
import { readsAny, viewQuery } from '../access/authority.ts';

import * as ir from '../../protocol/reads.ts';
import { constraintIndex } from '../schema/plan.ts';
import { coalescing } from '../query/engine.ts';
import {
	dry_run,
	stage,
	transformBridge,
	type Staging,
	type Verb,
	type WriteEngine
} from '../write/act.ts';
import {
	checked,
	compileCommit,
	executeCommit,
	compile_outcome_record,
	CommitAnswer,
	committed,
	type Commit,
	type RateCharge
} from '../write/commit.ts';
import { heard } from '../write/publication.kernel.ts';
import { settleCommit } from '../write/result.ts';
import { canonical, DEFAULT_QUERY, sha256_hex } from '@norbital-ai/store';
import { decided, KEY_REUSE } from '../write/sql.ts';
import { decodeInput, decodeAutomationInput, type Decoded } from './decode.ts';
import { unwritableFile } from '../decision.ts';
import { startCommit, storedOutcomeSql } from './index.sql.ts';
export { parse_callable, decode_acts } from './parse.ts';

type Caller = CallerContext & {};
type ActsRequest = import('../services.ts').ActsRequest;
type CallablesConfig = {
	engine: WriteEngine & { read: ReadsShape['run'] };
	live: ShapeOf<typeof Live>;
	wake: ShapeOf<typeof Wake>;
	drivers: Drivers['Service'];
	limits: Pick<RateLimits['Service'], 'charge'>;
	logs: Logs['Service'];
	identity?: IdentityHost | undefined;
};

type Refused = Extract<Outcome, { kind: 'refused' }>;
type Planned = PlannedCommit;
/** Planned generated verbs share their outer batch's commit and pending created rows. */
type Recorder = {
	commits: Planned[];
	/** Rows created by earlier planned verbs, keyed `model␀id`. */
	pending: Map<string, RowData>;
	/** Whether any act ran guest code: only a refusal guest code decided is recorded for a retry to answer. */
	guest: boolean;
};
type Performed = { output: Json; preview?: true } | { outcome: Outcome; guest: boolean };

const refused = (code: Refused['code'], message: string, field?: string): Refused => ({
	kind: 'refused',
	code,
	message,
	...(field === undefined ? {} : { field })
});
const HOUR = 3_600_000;
/** A batch named after its writes, each distinct model and verb once: `orders.update, parties.create`. */
const acted = (acts: ActsRequest['acts']) =>
	[...new Set(acts.map((act) => `${act.model}.${act.verb}`))].join(', ');
const problems = (d: Decoded) => d.problems.map((p) => `${p.path}: ${p.message}`).join('; ');
/** The `Holder` a started run records (`sys_run.starter`): a sync's authority, who may read an automation run's result. */
const starterOf = (a: Authority): Json => holderOf(a);
/** A start's trigger (`sys_run.trigger`): the person, and the agent conversation they started it through; a run's code is a schedule. */
export const triggerOf = (
	a: Authority,
	agent: { readonly conversation: string } | undefined,
	now: string
): RunTrigger =>
	a.actor.kind === 'system'
		? {
				kind: 'system',
				cause: 'schedule',
				key: null,
				at: now,
				...(visitorsWork(a) ? { visitor: true } : {}),
				by:
					agent !== undefined
						? { conversation: agent.conversation }
						: {
								automation:
									'automation' in a.actor.by
										? a.actor.by.automation
										: 'platform' in a.actor.by
											? a.actor.by.platform
											: a.actor.by.sync,
								run: a.actor.run
							}
			}
		: {
				kind: 'person',
				actor: a.actor,
				...(agent === undefined ? {} : { agent: { conversation: agent.conversation } }),
				...(visitorsWork(a) ? { visitor: true } : {})
			};
/** A start's due time: now, rounded as every due time is. */
function scheduledAt(now: string): string {
	const time = Date.parse(now);
	return new Date(roundedDueAt(time, time)).toISOString();
}
const START_LIMIT = '30/min';
/** Manual starts are limited per automation and starter. */
export const startCharge = (automation: string, authority: Authority): Charge => ({
	rule: `start:${automation}:${START_LIMIT}`,
	bucket: actor_ref(authority.actor),
	...parse_rate(START_LIMIT)
});

/**
 * What a batch commits through: the write engine over the request's tenant, the live sequence, the commit's publication,
 * and what the hub does of a commit whose answer never arrived (`Live.lost`).
 */
export type BatchEngine = WriteEngine & {
	readonly v: Effect.Effect<number>;
	readonly publish: (answer: CommitAnswer) => Effect.Effect<number>;
	readonly lost: Effect.Effect<void>;
	readonly identity?: IdentityHost | undefined;
};
/**
 * The one act pipeline: every generated verb, however it is called, is a batch planned by `stage` and committed here.
 * Each act records into the one commit; the first (in order) that does not commit is the outcome, recorded (it ran
 * guest code). Every act is staged (judged, its roots resolved) before any act's callbacks run, so each callback's
 * `as_of: 'write'` root reads every act's rows, whatever order they are planned in. Independent acts are staged, then
 * planned, at once over one coalesced reader — one round trip, one statement per step for the whole batch. A batch that
 * creates a row under a writer-minted `id` is staged and planned in order instead, each act seeing the rows the acts
 * before it create, so a later act's ref may name one.
 */
export const commitActs = (
	e: BatchEngine,
	r: ActsRequest,
	log?: InvocationEvents
): Effect.Effect<CallResult, import('../errors.ts').EngineError> => {
	const m = e.manifest,
		cat = catalog_of(m);
	/**
	 * One generated verb staged through the act pipeline, its creates readable by later acts; its plan records its
	 * planned commit (`sink`).
	 */
	const stageVerb = Effect.fn('Callables.stageVerb')(function* (
		model: string,
		verb: Verb,
		input: Json,
		c: Caller,
		rec: Recorder,
		on_conflict: NativeWriteConflict | undefined,
		batch: { db: TenantDbShape; into: (planned: Recorder['commits'][number]) => void },
		one: Pick<ActsRequest, 'restored' | 'sync'>
	): Effect.fn.Return<Outcome | Staging<Outcome>, import('../errors.ts').EngineError> {
		let planned: Planned | undefined;
		const guest = e.guest;
		const staged = yield* stage(
			{
				...e,
				db: batch.db,
				...(log === undefined ? {} : { log }),
				...(guest === undefined
					? {}
					: {
							guest: {
								invoke: (invocation, bridge) => (
									(rec.guest = true),
									guest.invoke(invocation, bridge)
								),
								invokeEach: (invocation, parts, bridge) => (
									(rec.guest = true),
									guest.invokeEach(invocation, parts, bridge)
								),
								invokeProgram: (program, invocation, bridge) => (
									(rec.guest = true),
									guest.invokeProgram(program, invocation, bridge)
								)
							}
						})
			},
			{
				model,
				verb,
				input,
				key: c.invocationId,
				authority: c.authority,
				observed: c.observed,
				readGuards: c.readGuards,
				bindings: c.bindings,
				invocationId: c.invocationId,
				on_conflict,
				...(one.restored === undefined ? {} : { restored: one.restored }),
				mode: {
					...(one.sync === undefined ? {} : { sync: one.sync }),
					pending: rec.pending,
					sink: (value) => {
						planned = value;
						batch.into(value);
					}
				}
			}
		);
		if ('kind' in staged) return staged;
		for (const { change } of staged.rows.items)
			if (change.op === 'create')
				rec.pending.set(`${change.model}\u0000${change.id}`, {
					...storedRow(cat, change.model, change.values),
					id: change.id,
					revision: 1,
					created_by: actor_id(c.authority.actor)
				});
		return {
			rows: staged.rows,
			...(staged.plannedRows === undefined ? {} : { plannedRows: staged.plannedRows }),
			plan: (siblings) =>
				Effect.map(staged.plan(siblings), (outcome): Outcome =>
					// The recorder already simulates successful writes until its outer statement; a routed one too (it commits there).
					outcome.kind === 'pending_approval' && planned !== undefined
						? {
								kind: 'committed',
								output: planned.commit.output,
								records: planned.commit.writes.map((write) => ({
									model: write.model,
									id: write.id,
									revision: write.op === 'create' ? 1 : write.revision + 1
								}))
							}
						: outcome
				)
		};
	});

	/** One act of recorded writes under one idempotency key: `body` records into the recorder, committed as one statement. */
	const atomic = Effect.fn('Callables.atomic')(function* (
		r: Caller & {
			key: string;
			issuedAt: string;
			retry?: boolean | undefined;
			rate?: readonly RateCharge[] | undefined;
			input: Json;
			/** What it writes, for the log: `orders.update`. */
			wrote?: string;
		},
		callable: string,
		input: Json,
		body: (rec: Recorder) => Effect.Effect<Performed, import('../errors.ts').EngineError>
	): Effect.fn.Return<CallResult, import('../errors.ts').EngineError> {
		const currentV = yield* e.v;
		const none = (outcome: Outcome): CallResult => ({
			outcome,
			captured: [],
			v: currentV
		});
		const age = Date.parse(r.bindings.now) - Date.parse(r.issuedAt);
		if (!(age <= 23 * HOUR && age >= -5 * 60_000))
			return none(refused('expired', 'The request expired; send it again.'));
		const actor = r.authority.actor;
		const key = sha256_hex(
			`${canonical({ actor: actor.kind === 'member' ? actor.id : actor, callable })}\u0000${r.key}`
		);
		const digest = sha256_hex(canonical({ callable, input }));
		const stored = Effect.fn('Callables.stored')(function* () {
			return yield* e.db.value(Schema.NullOr(importedOutcome), storedOutcomeSql(key, digest));
		});
		if (r.retry) {
			const previous = yield* stored();
			if (previous !== null) return none(previous);
		}
		const common = { key, digest, issuedAt: r.issuedAt, rate: r.rate ?? [] };
		const record = Effect.fn('Callables.recordOutcome')(function* (outcome: Outcome) {
			const answer = (yield* e.db.returning(
				CommitAnswer,
				compile_outcome_record(common, outcome)
			))[0];
			return none(answer?.outcome ?? outcome);
		});

		// a serialization failure replays the body once with the same clock and minted ids
		return yield* replayOnce<CallResult, import('../errors.ts').EngineError, never>(
			Effect.fn('Callables.replay')(function* (replay) {
				const rec: Recorder = { commits: [], pending: new Map(), guest: false };
				const p = yield* body(rec);
				if ('outcome' in p) return p.guest ? yield* record(p.outcome) : none(p.outcome);
				// a record moved since its writer observed it conflicts when any act here sets a moved field or its
				// callbacks read the record's table (whichever fields: a read names no field for certain)
				const stale = rec.commits
					.flatMap((x) => x.moved ?? [])
					.find(({ model, id, fields }) =>
						rec.commits.some(
							(x) =>
								x.reads?.includes(model) === true ||
								x.commit.writes.some(
									(w) =>
										w.model === model &&
										w.id === id &&
										(w.op !== 'update' || fields.some((field) => field in w.set))
								)
						)
					);
				if (stale !== undefined) {
					const conflict: Outcome = {
						kind: 'conflict',
						records: [{ model: stale.model, id: stale.id }]
					};
					return rec.guest ? yield* record(conflict) : none(conflict);
				}
				const writes = rec.commits.flatMap((plan) =>
					plan.commit.writes.map((write) => ({
						...write,
						erased: write.erased ?? (plan.commit.erasures?.length ?? 0) > 0
					}))
				);
				if (
					writes.length > LIMITS.changesPerAct ||
					utf8Bytes(JSON.stringify(writes)) > LIMITS.changeSetBytes
				)
					return yield* record(refused('overflow', 'The batch exceeds its native change budget.'));
				const seen = new Set<string>();
				const twice = writes.find((w) => seen.size === seen.add(`${w.model}\u0000${w.id}`).size);
				if (twice !== undefined)
					return yield* record(
						refused(
							'invalid_input',
							`The batch writes ${twice.model} ${twice.id} twice; one act writes a row once.`
						)
					);
				const approvals = rec.commits.flatMap((x) =>
					x.commit.mode?.kind === 'approval' ? [x.commit.mode] : []
				);
				// one statement opens one request: the first routed act's, holding every row the statement touches
				const approval = approvals[0];
				const routes = new Set(approvals.map((a) => canonical(a.route)));
				if (routes.size > 1)
					return yield* record(
						refused(
							'approval_split',
							'These changes need different approvals; submit them separately.'
						)
					);
				const resubmits = rec.commits.flatMap((planned) =>
					planned.commit.mode?.kind === 'resubmit' ? [planned.commit.mode] : []
				);
				if (
					new Set(resubmits.map((resubmit) => resubmit.request)).size > 1 ||
					(approval !== undefined && resubmits.length > 0)
				)
					return yield* record(refused('approval_split', 'Save each approval request separately.'));
				const syncMode = rec.commits.find((planned) => planned.commit.mode?.kind === 'sync')?.commit
					.mode;
				const mode = approval ?? resubmits[0] ?? syncMode;
				const guardedTables =
					r.readGuards !== undefined &&
					(r.readGuards.fingerprints.length > 0 || r.readGuards.inconsistent === true)
						? r.readGuards.tables
						: [];
				const tables = [
					...new Set([...rec.commits.flatMap((x) => x.lock?.tables ?? []), ...guardedTables])
				].sort();
				const erasures = rec.commits.flatMap((plan) => plan.commit.erasures ?? []);
				// an erase is never held: no request's statement carries one
				if (mode !== undefined && erasures.length > 0)
					return yield* record(
						refused('approval_split', 'An erase is never held for approval; submit it separately.')
					);

				const unchanged = rec.commits.flatMap((x) => x.commit.unchanged ?? []);
				const pieces = rec.commits.flatMap((x) => x.commit.pieces ?? []);
				const restored = rec.commits.flatMap((x) => x.commit.restored ?? []);
				const commit: Commit = {
					...common,
					now: r.bindings.now,
					today: r.bindings.today,
					actor,
					writer: writerOf(r.authority),
					writes,
					fingerprints: rec.commits.flatMap((x) => x.commit.fingerprints ?? []),
					...(r.readGuards === undefined ? {} : { readGuards: r.readGuards }),
					erasures,
					// each act's queued platform runs (a stale embedding's `fuselage.embed`) commit with the batch
					runs: rec.commits.flatMap((x) => x.commit.runs),
					output: p.output,
					// every field a recorded act plans reaches the one statement, so a verb answers alike whoever calls it
					...(writes.length === 0 && unchanged.length > 0 ? { unchanged } : {}),
					...(restored.length === 0 ? {} : { restored }),
					...(pieces.length === 0
						? {}
						: { pieces: (c, rows) => pieces.forEach((piece) => piece(c, rows)) }),
					...(mode === undefined ? {} : { mode })
				};
				const advisory = [...new Set(rec.commits.flatMap((x) => x.lock?.advisory ?? []))].sort();
				const lock: Lock | undefined =
					tables.length > 0
						? {
								tables,
								mode: 'SHARE ROW EXCLUSIVE' as const,
								...(advisory.length === 0 ? {} : { advisory })
							}
						: advisory.length > 0
							? { advisory }
							: undefined;
				if (p.preview === true)
					return none(
						yield* dry_run(
							e.db,
							[...checked(commit), yield* compileCommit(m, cat, commit)],
							lock,
							yield* constraintIndex(m)
						)
					);
				// The hub hears of a statement that was sent as its call ends, whatever becomes of this request
				// (`publication.kernel.ts`): an answer's rows are published; an ending that tells neither answer nor refusal
				// may have landed, so it is logged, every view is read again, and the call fails as it did.
				let sent = false;
				const db: TenantDbShape = {
					...e.db,
					transaction: (batch) =>
						Effect.suspend(() => {
							sent = true;
							return e.db.transaction(batch);
						})
				};
				const call = yield* Effect.uninterruptibleMask((restore) =>
					Effect.gen(function* () {
						const exit = yield* Effect.exit(restore(executeCommit(db, m, cat, commit, lock)));
						const failure = Exit.isFailure(exit)
							? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
							: undefined;
						// the database's own refusal decides an outcome; any other failure of the call throws here
						const constraints = failure === undefined ? undefined : yield* constraintIndex(m);
						const decision =
							failure === undefined || constraints === undefined
								? undefined
								: Result.try(() => decided(failure, constraints));
						const refusal =
							decision !== undefined && Result.isSuccess(decision) ? decision.success : undefined;
						if (sent || refusal !== undefined) {
							const ended = heard({
								answer: Exit.isSuccess(exit) ? exit.value[0] : undefined,
								// the database's own word that the statement failed. A lost connection (class 08), the wall
								// (`57014`, which the adapter also says of a statement it gave up on) and an outcome the
								// adapter marks unknown are no such word
								rolledBack:
									failure instanceof DbError &&
									failure.outcome_unknown !== true &&
									!failure.sqlstate.startsWith('08') &&
									failure.sqlstate !== '57014',
								refusal
							});
							if (ended.hears === 'rows')
								return { answer: ended.answer, v: yield* e.publish(ended.answer) };
							if (ended.hears === 'reread') {
								yield* Effect.logWarning(
									`The commit of ${r.wrote ?? callable} ended without its answer; it may have landed: every live view is read again.`,
									Exit.isFailure(exit) ? exit.cause : undefined
								);
								yield* e.lost;
							} else if (ended.refusal !== undefined) return { decision: ended.refusal };
						}
						if (Exit.isSuccess(exit))
							return yield* FuselageError.make(
								'internal',
								'commit',
								'the commit returned no answer'
							);
						return yield* decision !== undefined && Result.isFailure(decision)
							? Effect.die(decision.failure)
							: Effect.failCause(exit.cause);
					})
				);
				if ('decision' in call) {
					const { decision } = call;
					const settle = decision.record
						? record(decision.outcome)
						: Effect.succeed(none(decision.outcome));
					// a keep upsert that lost a race to create its row replays and finds it kept
					const lost =
						decision.outcome.kind === 'refused' &&
						decision.outcome.code === 'unique' &&
						rec.commits.some((x) => x.commit.kept === true);
					if (decision.replay || lost) return yield* replay(settle);
					return yield* settle;
				}
				const { answer, v } = call;
				if (log !== undefined) {
					const by = r.authority.actor;
					for (const line of connectionChanges(answer.captured))
						yield* log.emit('info', 'connection.changed', line);
					// a sync page is its connection's line (`connection.read`), and a change to a connection the one above
					if (
						!(by.kind === 'system' && 'sync' in by.by) &&
						writes.some(({ model }) => model !== 'sys_integration')
					)
						yield* log.emit('info', 'act.settled', {
							callable: r.wrote ?? callable,
							writes: writes.length
						});
				}
				const emailChanges = rec.commits.flatMap((x) => x.emailChanges ?? []);
				if (
					answer.outcome?.kind === 'committed' &&
					emailChanges.length > 0 &&
					e.identity !== undefined
				) {
					const identity = e.identity;
					yield* Effect.forEach(
						emailChanges,
						(ch) => deliverEmailChange(identity, ch.userId, ch.email, ch.tokenSecret),
						{ concurrency: 'unbounded' }
					);
				}
				return yield* settleCommit(answer, v, stored);
			})
		);
	});

	const input =
		r.outputs === undefined ? acts_json(r.acts) : { acts: acts_json(r.acts), outputs: r.outputs };
	if (r.acts.length !== 1 && (r.restored !== undefined || r.sync !== undefined))
		return Effect.fail(
			FuselageError.make('invalid', 'decode', 'A restore or sync page is one act.')
		);
	return atomic(
		{ ...r, input, wrote: acted(r.acts) },
		r.name,
		input,
		Effect.fn('Callables.body')(function* (rec) {
			const roots = r.acts.reduce((count, act) => {
				if (EffectArray.isArray(act.input)) return count + act.input.length;
				if (!Predicate.isObject(act.input)) return count;
				const rows =
					act.verb === 'import'
						? act.input['rows']
						: act.verb === 'erase'
							? act.input['target']
							: undefined;
				return count + (EffectArray.isArray(rows) ? rows.length : rows === undefined ? 0 : 1);
			}, 0);
			if (roots > LIMITS.act.rows || utf8Bytes(JSON.stringify(input)) > LIMITS.act.inputBytes)
				return {
					outcome: refused('overflow', 'The batch exceeds its native input budget.'),
					guest: false
				};
			const previews = r.acts.filter(
				(act) =>
					act.verb === 'import' && Predicate.isObject(act.input) && act.input['dry_run'] === true
			);
			const preview = previews.length > 0 && previews.length === r.acts.length;
			if (previews.length > 0 && !preview)
				return {
					outcome: refused(
						'invalid_input',
						'A dry-run import is previewed in a batch of dry runs only.'
					),
					guest: false
				};
			const invalid = r.acts.findIndex((act) =>
				act.verb === 'upsert' ? act.on_conflict === undefined : act.on_conflict !== undefined
			);
			if (invalid >= 0)
				return {
					outcome: refused(
						'invalid_input',
						'A batch upsert requires on_conflict; other verbs do not take it.',
						`${invalid}.on_conflict`
					),
					guest: false
				};
			// a writer-minted id is the only way a later act names a row an earlier one creates
			const ordered =
				r.acts.length > 1 &&
				r.acts.some(
					(act) =>
						act.verb === 'create' &&
						EffectArray.isArray(act.input) &&
						act.input.some((row) => Predicate.isObject(row) && typeof row['id'] === 'string')
				);
			const concurrency = ordered ? 1 : 'unbounded';
			const db = yield* coalescing(e.db, ordered ? undefined : r.acts.length);
			const plans: (Recorder['commits'][number] | undefined)[] = r.acts.map(() => undefined);
			// each act its own invocation: its minted ids are its own (two creates of one model mint apart)
			const staged = yield* Effect.forEach(
				r.acts,
				(a, i) =>
					stageVerb(
						a.model,
						a.verb,
						a.input,
						{ ...r, observed: a.observed, invocationId: `${r.invocationId}/${i}` },
						rec,
						a.on_conflict,
						{
							db,
							into: (p) => {
								plans[i] = p;
							}
						},
						r
					).pipe(Effect.ensuring(db.done)),
				{ concurrency }
			);
			// every staged act plans the rest, its callbacks reading the other acts' staged rows (and in an ordered batch,
			// the post-transform rows of earlier acts that already planned)
			const planning = staged.flatMap((one) => ('kind' in one ? [] : [one]));
			const current = planning.map((one) => one.rows);
			yield* db.join(planning.length);
			const outcomes = yield* Effect.forEach(
				staged,
				(one) => {
					if ('kind' in one) return Effect.succeed(one);
					const at = planning.indexOf(one);
					return one.plan(current.filter((_, index) => index !== at)).pipe(
						Effect.tap((outcome) =>
							Effect.sync(() => {
								if (!ordered || outcome.kind !== 'committed') return;
								const after = one.plannedRows?.();
								if (after !== undefined) current[at] = after;
							})
						),
						Effect.ensuring(db.done)
					);
				},
				{ concurrency }
			);
			const bad = outcomes.find((o) => o.kind !== 'committed');
			if (bad !== undefined) return { outcome: bad, guest: rec.guest && !preview };
			for (const p of plans) if (p !== undefined) rec.commits.push(p);
			const outputs = outcomes.map((outcome) =>
				outcome.kind === 'committed' ? outcome.output : null
			);
			const output =
				r.outputs === undefined
					? outputs
					: Object.fromEntries(r.outputs.map((name, index) => [name, outputs[index] ?? null]));
			return { output, ...(preview ? { preview: true as const } : {}) };
		})
	);
};

function makeCallables(config: CallablesConfig): CallablesShape {
	const e = config.engine,
		m = e.manifest,
		cat = catalog_of(m);
	/**
	 * Only manual starts (the `start` callable, Run now, the agent) are charged; cron and model effect runs, and the acts
	 * a run's body performs, are never rate limited. A queued start is saved with its run; a call queues none, and its
	 * minute's count lives in memory.
	 */
	const mayStart = (automation: string, r: Pick<StartRequest, 'authority' | 'bindings'>) =>
		Effect.map(
			config.limits.charge([startCharge(automation, r.authority)], Date.parse(r.bindings.now)),
			({ ok }) => ok
		);
	const publish = (answer: CommitAnswer) =>
		committed(answer).pipe(
			Effect.provideService(Live, config.live),
			Effect.provideService(Wake, config.wake),
			Effect.provideService(TenantDb, e.db),
			Effect.provideService(Drivers, config.drivers)
		);

	/** A start or schedule needs the automation in `capabilities.automations`; its input decodes. */
	function startable(name: string, auth: Authority): Refused | null {
		// a visitor's authority holds only the calls its public policies name; it learns nothing of any other automation
		if (auth.actor.kind === 'visitor' && !auth.automations.includes(name))
			return refused('forbidden', 'Visitors may not start this.');
		const spec = m.automations[name];
		if (spec === undefined) return refused('not_found', `'${name}' is not an automation.`);
		if (!auth.admin && !auth.automations.includes(name))
			return refused('forbidden', `You may not start '${name}'.`);
		return null;
	}

	const admitAutomation = Effect.fn('Callables.admitAutomation')(function* (
		r: Omit<AutomationRequest, 'input'> & {
			readonly inputs: readonly Json[];
			readonly allow_disabled?: boolean | undefined;
		}
	): Effect.fn.Return<readonly Json[] | Refused, import('../errors.ts').EngineError> {
		if (!(yield* mayStart(r.automation, r))) return refused('rate_limited', RATE_LIMITED);
		const no = startable(r.automation, r.authority);
		if (no !== null) return no;
		const spec = m.automations[r.automation];
		if (spec === undefined) return refused('not_found', `'${r.automation}' is not an automation.`);
		if (spec.mode !== 'call' && (yield* disabledAutomations(e.db)).includes(r.automation)) {
			const mayOverride =
				r.allow_disabled === true && r.authority.admin && r.authority.actor.kind === 'member';
			if (!mayOverride)
				return refused(
					'forbidden',
					r.authority.admin && r.authority.actor.kind === 'member'
						? 'This automation is turned off. Confirm to run it once anyway.'
						: 'This automation is turned off.'
				);
		}
		// the scope a run may aim at, as a write grant's: the `default` query when the starter holds it, else its own
		// named query (a narrower audience's); a wider query never widens a starter that holds `default`
		const aim = (model: string) => viewQuery(m, r.authority, model);
		const inputs: Json[] = [];
		for (const input of r.inputs) {
			const decoded = decodeAutomationInput(spec.input, input);
			if (!decoded.ok) return refused('invalid_input', problems(decoded), decoded.problems[0].path);
			const refs = decoded.refs;
			const unread = refs.find((ref) => aim(ref.model) === undefined);
			if (unread !== undefined)
				return refused('not_found', `No readable ${unread.model} has this id.`, unread.field);
			if (refs.length > 0) {
				// an id input names a record in that scope, the one its write grants reach
				const found = yield* e.read(
					yield* Effect.forEach(refs, (ref) =>
						Effect.map(
							ir.read(cat, ref.model, {
								where:
									ref.where === undefined || Object.keys(ref.where).length === 0
										? { id: { eq: ref.id } }
										: { and: [{ id: { eq: ref.id } }, ref.where] },
								select: { id: true },
								limit: 1
							}),
							(read) =>
								read.kind === 'read' ? { ...read, query: aim(ref.model) ?? DEFAULT_QUERY } : read
						)
					),
					{ as: 'caller', authority: r.authority },
					r.bindings
				);
				const missing = refs.find((_, index) => {
					const page = found[index];
					const rows = Predicate.isObject(page) ? page['rows'] : undefined;
					return !EffectArray.isArray(rows) || rows.length === 0;
				});
				if (missing !== undefined)
					return refused('not_found', `No readable ${missing.model} has this id.`, missing.field);
			}
			// a file input is the caller's own upload for this automation or a file they already read
			if (
				r.authority.actor.kind === 'member' ||
				r.authority.actor.kind === 'api_key' ||
				r.authority.actor.kind === 'visitor'
			) {
				const unwritable = yield* unwritableFile(
					{ manifest: m, db: e.db, read: e.read, authority: r.authority, bindings: r.bindings },
					(decoded.files ?? []).map((file) => ({ ...file, owner: r.automation }))
				);
				if (unwritable !== undefined)
					return refused(
						'not_found',
						'No file of yours, or that you can read, has this id.',
						unwritable.field
					);
			}
			inputs.push(decoded.value);
		}
		return inputs;
	});

	/** Both admissions use the same durable ids, capture, retry and wake protocol. */
	const queue = Effect.fn('Callables.queue')(function* (
		r: StartRequest
	): Effect.fn.Return<Outcome, import('../errors.ts').EngineError> {
		const first = r.runs[0];
		if (first === undefined)
			return refused('invalid_input', 'A start names at least one run.', 'runs');
		for (const run of r.runs)
			if (!UUID_PATTERN.test(run.id))
				return refused('invalid_input', 'A run id is a client-minted uuid.', 'id');
		const due = yield* Effect.try({
			try: () => scheduledAt(r.bindings.now),
			catch: (error) =>
				error instanceof FuselageError
					? error
					: FuselageError.make('invalid_input', 'decode', String(error))
		});
		// a run's own start is a link of its chain, as its schedules are
		const depth = r.authority.run === undefined ? 0 : r.authority.run.depth + 1;
		if (depth > LIMITS.writeDepth)
			return refused('overflow', `Runs chain at most ${LIMITS.writeDepth} deep.`);
		// the starter: a sync runs as them; an automation run records them as its trigger and runs as the system
		const starter = starterOf(r.authority),
			trigger = triggerOf(r.authority, r.agent ?? r.authority.agent, r.bindings.now);
		const actor = actor_ref(r.authority.actor);
		const queued = startCommit({
			automation: r.automation,
			runs: r.runs,
			due,
			depth,
			actor,
			starter,
			trigger,
			charge: startCharge(r.automation, r.authority),
			now: Date.parse(r.bindings.now)
		});
		const result = yield* nativeCommit(
			e.db.write,
			config.live.publish,
			queued.chain,
			Schema.Struct({
				...CapturedResult.fields,
				created: Schema.Number,
				same: Schema.Number,
				next_due: Schema.NullOr(Schema.String)
			}),
			queued.select
		);
		if (result.next_due !== null) yield* config.wake.at(result.next_due);
		return result.created + result.same === r.runs.length
			? {
					kind: 'committed',
					output: { id: first.id, automation: r.automation, ids: r.runs.map((run) => run.id) },
					records: []
				}
			: KEY_REUSE;
	});
	const start = Effect.fn('Callables.start')(function* (r: StartRequest) {
		if (m.automations[r.automation]?.mode === 'call')
			return refused('invalid_input', 'Call-mode automations execute in the request.');
		const admitted = yield* admitAutomation({ ...r, inputs: r.runs.map((run) => run.input) });
		if ('kind' in admitted) return admitted;
		const runs: StartRequest['runs'][number][] = [];
		for (const [index, run] of r.runs.entries()) {
			const input = admitted[index];
			if (input === undefined)
				return yield* FuselageError.make('internal', 'admission', 'The admitted run has no input.');
			runs.push({ ...run, input });
		}
		return yield* queue({ ...r, runs });
	});
	const sync_control = Effect.fn('Callables.sync_control')(function* (r: SyncControlRequest) {
		const entry = m.exposures[r.model]?.syncs?.[r.sync];
		// a file's transfer is a person's; a remote sync's "Sync now" also a run's that holds it
		if (
			r.authority.actor.kind !== 'member' &&
			(r.authority.run === undefined || entry?.with === 'file')
		)
			return refused('forbidden', 'Only members and automations may use manual sync controls.');
		if (entry === undefined) return refused('not_found', 'This model has no such sync.');
		const automation = `${r.model}.sync.${r.sync}`;
		if (!(yield* mayStart(automation, r))) return refused('rate_limited', RATE_LIMITED);
		let input: Json;
		if (entry.with === 'file') {
			if (!fileSyncAdmits(r.authority, r.model, r.input))
				return refused('forbidden', `You may not transfer '${r.model}'.`);
			const decoded = yield* Effect.result(
				Schema.decodeUnknownEffect(FileSyncInput, { onExcessProperty: 'error' })(r.input)
			);
			if (Result.isFailure(decoded)) return refused('invalid_input', decoded.failure.message);
			input = decoded.success;
		} else {
			if (
				entry.read !== true ||
				!readsAny(r.authority, r.model) ||
				(!r.authority.admin && !r.authority.capabilities.syncs.includes(`${r.model}.${r.sync}`))
			)
				return refused('forbidden', `You may not refresh '${r.model}.${r.sync}'.`);
			const decoded = decodeInput(
				{ instance: { kind: 'text', optional: true }, partition: { kind: 'text', optional: true } },
				r.input
			);
			if (!decoded.ok) return refused('invalid_input', problems(decoded), decoded.problems[0].path);
			input = decoded.value;
		}
		return yield* queue({
			automation,
			runs: [{ id: r.id, input }],
			authority: r.authority,
			bindings: r.bindings,
			...(r.agent === undefined ? {} : { agent: r.agent })
		});
	});

	return {
		admitAutomation,
		sync_control: (request: SyncControlRequest) =>
			audited(
				e.db,
				{
					category: 'automation',
					action: `${request.model}.${request.sync}.sync_control`,
					...auditContext(request.authority, {
						model: request.model,
						sync: request.sync,
						id: request.id,
						input: request.input
					})
				},
				sync_control(request)
			),
		acts: (request: ActsRequest) =>
			Effect.scoped(
				Effect.gen(function* () {
					const log = invocationEvents(config.logs, request.invocationId, request.authority);
					// whether the batch sent a statement that may carry its audit receipt: a refusal decided before any
					// statement settles its audit operation without reading the tenant
					let issued = false;
					const tracked = TenantDb.typed({
						...e.db,
						write: (statement, lock) =>
							Effect.suspend(() => {
								issued = true;
								return e.db.write(statement, lock);
							}),
						transaction: (batch) =>
							Effect.suspend(() => {
								issued = true;
								return e.db.transaction(batch);
							})
					});
					return yield* audited(
						e.db,
						{
							category: 'write',
							action: acted(request.acts),
							invocation: request.invocationId,
							...auditContext(request.authority, acts_json(request.acts)),
							outcomeKey: sha256_hex(
								`${canonical({ actor: request.authority.actor.kind === 'member' ? request.authority.actor.id : request.authority.actor, callable: request.name })}\u0000${request.key}`
							),
							digest: sha256_hex(
								canonical({
									callable: request.name,
									input:
										request.outputs === undefined
											? request.acts
											: { acts: request.acts, outputs: request.outputs }
								})
							)
						},
						commitActs(
							{
								...e,
								db: tracked,
								v: config.live.v,
								publish,
								lost: config.live.lost,
								...(config.identity === undefined ? {} : { identity: config.identity })
							},
							request,
							log
						),
						() => issued
					);
				})
			),
		start: (request: StartRequest) =>
			audited(
				e.db,
				{
					category: 'automation',
					action: `${request.automation}.start`,
					...auditContext(request.authority, { automation: request.automation, runs: request.runs })
				},
				start(request)
			)
	};
}

// ── visitors and what an outcome may say to whom ──

/**
 * The surfaces a visitor request may reach: `read`/`get` of granted reads, generated `create`, and a call of a
 * `mode: 'call'` automation its public policies name (an authority holds no other for a visitor).
 */
type Surface =
	{ read: string } | { act: string; verb: string } | { run: string } | { other: string };
export function admit_visitor(auth: Authority, s: Surface): Refused | null {
	if (auth.actor.kind !== 'visitor') return null;
	const ok =
		'read' in s
			? readsAny(auth, s.read)
			: 'act' in s
				? s.verb === 'create' && (auth.models[s.act]?.create.length ?? 0) > 0
				: 'run' in s
					? auth.automations.includes(s.run)
					: false;
	return ok ? null : refused('forbidden', 'Visitors may not do this.');
}

export const CallablesLive = Layer.effect(
	Callables,
	Effect.gen(function* () {
		const manifest = yield* Manifest,
			audit = yield* Audit,
			db = yield* TenantDb,
			guest = yield* Guest,
			reader = yield* Reads;
		const live = yield* Live,
			wake = yield* Wake,
			drivers = yield* Drivers,
			limits = yield* RateLimits,
			logs = yield* Logs,
			identity = yield* HostIdentity;
		const native: WriteEngine & { read: ReadsShape['run'] } = {
			manifest,
			db,
			guest,
			approval: approval_hook(manifest, db, live.publish),
			bridge: (invocation, over = db) => transformBridge(manifest, over, invocation),
			read: reader.run
		};
		const callables = makeCallables({
			engine: native,
			live,
			wake,
			drivers,
			limits,
			logs,
			identity
		});
		return Callables.of({
			admitAutomation: callables.admitAutomation,
			sync_control: (request) =>
				callables.sync_control(request).pipe(Effect.provideService(Audit, audit)),
			acts: (request) => callables.acts(request).pipe(Effect.provideService(Audit, audit)),
			start: (request) => callables.start(request).pipe(Effect.provideService(Audit, audit))
		});
	})
);
