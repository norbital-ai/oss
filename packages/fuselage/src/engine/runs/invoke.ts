import { teamGraph, teamPolicies } from '../identity/graph.ts';
import { memberTeams, membershipModels } from '../identity/teams.ts';
import { Authorities } from '../identity/actor.ts';
import { actor_ref } from '../access/actor.ts';
import { runPiece } from './rows.ts';
// One body execution path for queued attempts and request calls. Only a durable attempt supplies ledger controls.
import { Cause, Clock, Deferred, Effect, Exit, Layer, Option, Predicate, Result, Schema, Semaphore } from 'effect';
import { SecureRandom } from 'effect/crypto';
import * as EffectArray from 'effect/Array';
import { canonical, sha256_hex } from '@norbital-ai/store';
import { UUID_PATTERN } from '@norbital-ai/store/kind';

import type { Json } from '../../decl/values.ts';
import { FuselageError } from '../../protocol/errors.ts';
import { WriteOutcome } from '../../protocol/schema.ts';
import type { ReadIR } from '../../protocol/reads.ts';
import { type Holder } from '../access/authority.ts';
import { AgentHost } from '../agent/index.ts';
import { inferArgsOf, infer_facility, type InferTool } from '../agent/ai.ts';
import { automationBrowserProfile } from '../agent/browser.ts';
import { SaidContent, StepContent } from '../agent/schema.ts';
import { type AiMessage, Port, type PortFailure, type ToolBehavior } from '@norbital-ai/host-api';
import { readInferTool } from '../agent/tools.ts';
import { triggerOf } from '../callables/index.ts';
import { decodeAutomationInput, withInputDefaults } from '../callables/decode.ts';
import { decodeOutput } from '../callables/output.ts';
import {
	LIMITS,
	cross_failure,
	type CrossAnswer,
	type Outcome,
	type RunTrigger
} from '../contracts.ts';
import { prepareSend, sendPiece } from '../conversations/outbound.ts';
import { preview, stableId } from '../conversations/store.ts';
import { SqlReadCapture, TenantDb } from '../db/tenant-db.ts';
import { CapturedResult, nativeCommit, nativeCommits } from '../db/captured.ts';
import { DecisionTrace, readableFile } from '../decision.ts';
import { is_transient, type EngineError } from '../errors.ts';
import { EmbedInputs, ImageOptions, Reference, storeFile, TASK_NEEDS_RUN } from '../facilities.ts';
import { makeParking } from '../parking.ts';
import { instanceRequest } from '../integrations/instances.ts';
import type { EngineManifest } from '../manifest.ts';
import { notice_sends, noticeRows } from '../notifications/notify.ts';
import { NOTICE_DELIVER } from '../notifications/queue.ts';
import { DELIVER } from '../integrations/outbound.ts';
import { RenderGrants, render_record } from '../render.ts';
import { Ai, Browser, Drivers, Files, GuestIsolates, Logs, Render, RunUnits } from '../ports.ts';
import { ReadDeps } from '../query/engine.ts';
import { bindingsAt } from '../query/reader.ts';
import { Activation, Automations, Callables, Facilities, Guest, Identity, Live, Manifest, Reads, Turns, Wake,
 type AutomationExecution, type AutomationJob, type AutomationRequest, type CrossCall, type FacilityCall, acts_json } from '../services.ts';

import { Chain, GATED, makeReadGuards, noticeInsert } from '../write/sql.ts';
import { chunked } from '../write/commit.ts';
import { cancelKeyed, effectOf, enqueue, next_due } from './queue.ts';
import { effectImages, loadInputRows } from './input.ts';
import { journalEntry, journalFits, replayed, WaitOn, WaitState, Woke } from './wait.ts';
import { isFacility } from '../guest/runner.ts';
import { catalog_of } from '../access/pred.ts';
import { viewOutput } from '../access/authority.ts';
import * as ir from '../../protocol/reads.ts';
import { BUCKET_MS, iso, materialize, schedule_due_at } from './time.ts';
type Starter = Holder;
const EFFECTS = new Set(['act', 'schedule', 'unschedule', 'wake', 'notify', 'send', 'request', 'progress', 'wait']);
/** External host I/O facilities whose batch loops step their CPU unit per crossing (pure JS loops still hit 3 s). */
const STEPPED_FACILITIES = new Set([
	'ai.embed',
	'ai.sys_1.decide',
	'files.image',
	'convert.document',
	'convert.ingest',
	'web.fetch',
	'web.search',
	'browser.open',
	'browser.act',
	'browser.read',
	'browser.screenshot',
	'browser.download'
]);
/**
 * What a facility call is to a run's gates, decoded once from its arguments with the shapes the dispatcher takes: the
 * stored files it reads (each must be the run's to read), whether it stores a new one (then the run's own),
 * and the host tools an inference names. Arguments of another shape gate nothing; the dispatcher refuses them.
 */
type CallFacts = {
	readonly reads: readonly string[];
	readonly stores: boolean;
	readonly tools: readonly string[] | undefined;
};
/** A `TransientFile` as a crossing carries it: its bytes in the call's `bins`. */
const TransientAttachment = Schema.Struct({
	name: Schema.String,
	mime: Schema.String,
	bytes: Schema.Struct({ $bin: Schema.Int })
});
const decodeIngestOptions = Schema.decodeUnknownOption(
	Schema.Struct({ for: Schema.optionalKey(Schema.String) })
);
const decodeJsonRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));
const decodeJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json));
const decodeTransientAttachment = Schema.decodeUnknownOption(TransientAttachment);
const decodeWaitState = Schema.decodeUnknownOption(WaitState);
const decodeWaitOn = Schema.decodeUnknownOption(WaitOn);
const decodeTaskRequest = Schema.decodeUnknownOption(
	Schema.Struct({
		description: Schema.String,
		prompt: Schema.String,
		key: Schema.optionalKey(Schema.NonEmptyString),
		files: Schema.optionalKey(Schema.Array(Schema.Struct({ id: Schema.String })))
	})
);
const decodeNamedInfer = Schema.decodeUnknownOption(
	Schema.Struct({
		label: Schema.optionalKey(Schema.String),
		model: Schema.optionalKey(Schema.String)
	})
);
const decodeProgressInput = Schema.decodeUnknownEffect(
	Schema.Struct({
		ratio: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
		text: Schema.optionalKey(Schema.String)
	})
);
const decodeWriteOutcome = Schema.decodeUnknownEffect(WriteOutcome);
const NO_FACTS: CallFacts = { reads: [], stores: false, tools: undefined };
// built lazily once on first call: `facilities.ts` reaches this module through `decisions`, so its schemas are not there at load
const makeFactDecoders = () => ({
	referenceOf: Schema.decodeUnknownOption(Reference),
	imageOptionsOf: Schema.decodeUnknownOption(ImageOptions),
	documentOptionsOf: Schema.decodeUnknownOption(
		Schema.Struct({ reference: Schema.optionalKey(Reference) })
	),
	embedInputsOf: Schema.decodeUnknownOption(EmbedInputs)
});
let factDecoders: ReturnType<typeof makeFactDecoders> | undefined;
function factsOf(call: FacilityCall): CallFacts {
	factDecoders ??= makeFactDecoders();
	const [first, options] = call.args,
		{ referenceOf, imageOptionsOf, documentOptionsOf, embedInputsOf } = factDecoders;
	const ids = (refs: readonly (string | { readonly id: string })[]) =>
		refs.flatMap((ref) => (typeof ref === 'string' ? [] : [ref.id]));
	switch (call._tag) {
		case 'files.put':
		case 'browser.download':
			return { ...NO_FACTS, stores: true };
		case 'files.image':
			return {
				...NO_FACTS,
				reads: ids(Option.toArray(referenceOf(first))),
				stores: Option.exists(imageOptionsOf(options ?? {}), (o) => o.jpeg !== undefined)
			};
		case 'files.meta':
		case 'files.get':
		case 'files.url':
			return { ...NO_FACTS, reads: ids(Option.toArray(referenceOf(first))) };
		case 'convert.ingest':
			return {
				...NO_FACTS,
				reads: ids(Option.toArray(referenceOf(first))),
				stores: Option.exists(decodeIngestOptions(options ?? {}), (o) => o.for !== undefined)
			};
		case 'convert.document':
			return {
				...NO_FACTS,
				reads: ids(
					Option.toArray(documentOptionsOf(options)).flatMap((o) =>
						o.reference === undefined ? [] : [o.reference]
					)
				),
				stores: true
			};
		case 'ai.embed':
			return {
				...NO_FACTS,
				reads: ids(Option.getOrElse(embedInputsOf(first), () => []))
			};
		case 'ai.sys_2.infer': {
			const a = Option.getOrUndefined(inferArgsOf(first ?? {}));
			return { ...NO_FACTS, reads: ids(a?.files ?? []), tools: a?.tools };
		}
		default:
			return NO_FACTS;
	}
}
/** An inference's messages as its transcript rows hold them: a tool step, or a prompt's or reply's words. */
const stepOf = Schema.decodeUnknownOption(StepContent),
	saidOf = Schema.decodeUnknownOption(SaidContent);
const failure = (error: EngineError): CrossAnswer =>
	cross_failure(error._tag === 'FuselageError' ? error.code : 'internal', error.message);
const CreatedFile = Schema.Struct({
	id: Schema.String.check(Schema.isUUID()),
	name: Schema.String,
	mime: Schema.String,
	bytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
});
const decodeCreatedFiles = Schema.decodeUnknownEffect(
	Schema.Union([CreatedFile, Schema.Struct({ images: Schema.Array(CreatedFile) })])
);
/**
 * Who a run's schedule records as its starter, the person who may read its result: an effect's writer (the holder it
 * runs as), else this run's own starter.
 */
const starterOf = (run: AutomationExecution, holder: Holder): Starter | null =>
	holder.actor.kind === 'system' ? run.starter : holder;
/** What a run's schedule records as the scheduled run's trigger: the effect and its rows, or the scheduling run. */
function scheduledBy(m: EngineManifest, run: AutomationExecution, durable: boolean): RunTrigger {
	const effect = effectOf(m, run.automation);
	const images = effect === undefined ? Option.none() : effectImages(run.input);
	if (!durable) return { kind: 'system', cause: 'schedule', by: { automation: run.automation, invocation: run.id } };
	return effect !== undefined && Option.isSome(images)
		? {
				kind: 'system',
				cause: 'effect',
				model: effect.model,
				verb: effect.verb,
				records: images.value.ids
			}
		: { kind: 'system', cause: 'schedule', by: { automation: run.automation, run: run.id } };
}
export const AutomationsLive = Layer.effect(Automations, Effect.gen(function* () {
	const m = yield* Manifest, db = yield* TenantDb, activation = yield* Activation,
		guest = yield* Guest, reads = yield* Reads, calls = yield* Callables, identity = yield* Identity,
		live = yield* Live, facilities = yield* Facilities, browser = yield* Browser,
		drivers = yield* Drivers, wake = yield* Wake, ai = yield* Ai, logs = yield* Logs, agentHost = yield* AgentHost, turns = yield* Turns,
		guestIsolates = yield* Effect.serviceOption(GuestIsolates),
		render = yield* Render, grants = yield* RenderGrants, files = yield* Files;
	const crypto = yield* SecureRandom.SecureRandom;
	const newId = crypto.uuidV7();
	const parking = makeParking();
	const members = new Authorities(m, activation.release);
	/**
	 * A message's or notice's attachments with the run's bytes (`TransientFile`: `{ name, mime, bytes: { $bin } }`) stored
	 * for `owner`, the delivery: the outbox's own file, never a record's.
	 */
	// ponytail: a retried attempt stores its bytes again; the delivery's files are never collected, as converted notice documents
	const hold = (value: Json, bins: readonly Uint8Array[], owner: string): Effect.Effect<Json, FuselageError> => {
		const object = decodeJsonRecord(value);
		const list = Option.flatMap(object, (o) => decodeJsonArray(o['attachments']));
		if (Option.isNone(object) || Option.isNone(list)) return Effect.succeed(value);
		return Effect.forEach(list.value, (attachment): Effect.Effect<Json, FuselageError> => {
			const held = decodeTransientAttachment(attachment);
			if (Option.isNone(held)) return Effect.succeed(attachment);
			const bytes = bins[held.value.bytes.$bin];
			if (bytes === undefined)
				return Effect.fail(FuselageError.make('invalid_input', 'guest', 'an attachment names bytes its call did not carry'));
			return storeFile({ db, manifest: m, files })(
				bytes,
				{ name: held.value.name, mime: held.value.mime, for: owner },
				owner,
				LIMITS.crossingBytes
			).pipe(
				Effect.map((file): Json => ({ id: file.id, name: file.name, mime: file.mime })),
				Effect.mapError((error) =>
					FuselageError.make(
						error._tag === 'Unavailable' ? 'unavailable' : 'upstream',
						'facility',
						error._tag === 'Unavailable' ? error.reason : error.message
					)
				)
			);
		}).pipe(Effect.map((attachments): Json => ({ ...object.value, attachments })));
	};
		const invoke = (
			run: AutomationExecution,
			holder: Holder,
			input: Json,
			job?: AutomationJob
		) =>
			Effect.gen(function* () {
				const modelEffect = effectOf(m, run.automation);
				const starter = run.trigger?.kind === 'person' ? run.trigger.actor : undefined;
				const identityModels = new Set(['sys_user', 'sys_team', ...membershipModels(m.workspace)]);
				let verifiedStarter:
					| { readonly epoch: number; readonly writes: number; readonly today: string }
					| undefined;
				// A queued or resumed workflow may still carry its starter's previous role in the audit snapshot.
				const checkStarter = Effect.fnUntraced(function* () {
					if (!m.workspace.memberships || starter?.kind !== 'member') return;
					const epoch = live.identityEpoch();
					const writes = db.identityWrites() + db.teamWrites();
					const today = bindingsAt(yield* Clock.currentTimeMillis, m.workspace.tz).today;
					if (
						verifiedStarter !== undefined &&
						verifiedStarter.epoch === epoch &&
						verifiedStarter.writes === writes &&
						verifiedStarter.today === today
					)
						return;
					const current = yield* members.member(db, live.publish, starter.id);
					if (
						current === null ||
						current.actor.kind !== 'member' ||
						(starter.admin && !current.admin) ||
						!starter.teams.every(
							(team) => current.actor.kind === 'member' && current.actor.teams.includes(team)
						)
					)
						return yield* FuselageError.make(
							'forbidden',
							'admission',
							'The member’s access changed after this automation was started.'
						);
					verifiedStarter = { epoch, writes, today };
				});
				yield* checkStarter();
				if (modelEffect !== undefined && job?.event === undefined)
					return yield* FuselageError.make('invalid_input', 'decode', 'The effect run has no decoded event.');
				// A run's browser tab is its own: closed by this scope on success, failure or interruption.
				const browseProfile = automationBrowserProfile(run.automation, run.id);
				yield* browser.scoped(browseProfile).pipe(Effect.mapError((error) => FuselageError.make(error._tag === 'Unavailable' ? 'unavailable' : 'upstream', 'facility', error.message, error)));
				const record = job?.record ?? Effect.succeed(true);
				// a run that waited runs again from the start on its first clock, its crossings answered from its journal
				const waited = Option.getOrUndefined(decodeWaitState(run.wait ?? null));
				const restoredScan: Json | undefined =
					job !== undefined && Predicate.isObject(run.progress) && !EffectArray.isArray(run.progress)
						? (run.progress['$scan'] ?? undefined)
						: undefined;
				const journal: WaitState['journal'][number][] = [];
				let replay = 0,
					journalBytes = 0;
				const now = waited === undefined ? yield* Clock.currentTimeMillis : Date.parse(waited.now),
					b = bindingsAt(now, m.workspace.tz),
					// the run's writes queue model effects one deeper, as this holder (`writerOf`)
					authority = { ...(yield* identity.authority(holder)), run: { depth: run.depth, holder } };
				// One optimistic read boundary per confirmed commit, retained across failures within this attempt.
				const priorReads = makeReadGuards(activation.release);
				// Only native write admission is sequenced; inference and other facilities remain parallel.
				const writeLane = yield* Semaphore.make(1);
				const nativeTables = new Set([
					...Object.keys(m.models),
					'fus_schema',
					'fus_history',
					'fus_seq',
					'fus_idem',
					'fus_idem_outcome',
					'fus_rate',
					'fus_push_subscriptions',
					'fus_notification_preferences',
					'fus_conversation_notify',
					'fus_host_nonce',
					'fus_credential',
					'fus_approvals'
				]);
				const readCaller = Effect.fn('Runs.readCaller')(function* (requests: readonly ReadIR[]) {
					if (requests.length === 0) return [];
					const tables = new Set<string>();
					const observation = priorReads.begin(tables);
					const capture = {
						read: (
							statements: Parameters<typeof observation.capture.read>[0],
							execute: Parameters<typeof observation.capture.read>[1]
						) => {
							// Native SQL may also read approval, history, sync or agent metadata outside the business IR.
							// Restrict conservative identifier matches to existing native tables; no authored SQL is admitted.
							for (const statement of statements)
								for (const match of statement.text.matchAll(
									/\b(?:FROM|JOIN)\s+(?:"((?:[^"]|"")*)"|([a-z_][a-z0-9_]*))/gi
								)) {
									const table =
										match[1] === undefined
											? match[2]?.toLowerCase()
											: match[1].replaceAll('""', '"');
									if (table !== undefined && nativeTables.has(table)) tables.add(table);
								}
							return observation.capture.read(statements, execute);
						}
					};
					return yield* reads.run(requests, { as: 'caller', authority }, b, 'Server').pipe(
						Effect.provideService(SqlReadCapture, capture),
						Effect.provideService(ReadDeps, tables),
						Effect.tap(() =>
							Effect.try({
								try: observation.finish,
								catch: (error) =>
									error instanceof FuselageError
										? error
										: FuselageError.make('internal', 'admission', String(error), error)
							})
						)
					);
				});
				const hydrated = yield* Effect.result(loadInputRows(m, m.automations[run.automation]?.input, input, readCaller));
				if (Result.isFailure(hydrated)) {
					const error = hydrated.failure;
					return { kind: 'failed' as const, error: error._tag === 'FuselageError' ? error
						: FuselageError.make(is_transient(error) ? 'upstream' : 'internal', 'admission', error.message, error) };
				}
				input = hydrated.success;
				const createdFiles = new Set<string>();
				// keys are per run, never per attempt: a rerun starts from the beginning, and each act or notice its last attempt
				// committed answers again from that commit instead of applying twice
				const seen = new Map<string, number>();
				const keyOf = (kind: string, target: string, args: Json) => {
					const digest = sha256_hex(canonical([kind, target, args])),
						ordinal = seen.get(digest) ?? 0;
					seen.set(digest, ordinal + 1);
					return `${run.id}:${digest}:${ordinal}`;
				};
				/** One statement of a run's own effect (schedule, notify, send), ungated. */
				const effect = (pieces: (c: Chain) => void, outcome: (c: Chain) => string) =>
					Effect.gen(function* () {
						const c = new Chain();
						c.cte('idem', 'SELECT 1 AS active');
						pieces(c);
						const result = yield* nativeCommit(db.write, live.publish, c,
							Schema.Struct({
								...CapturedResult.fields,
								outcome: Schema.Json,
								next_due: Schema.NullOr(Schema.String)
							}),
							`${outcome(c)} AS outcome, (${next_due(c)})::text AS next_due`
						);
						if (result.next_due !== null) yield* wake.at(result.next_due);
						return result.outcome;
					});
				const rememberFile = (facts: CallFacts, answer: CrossAnswer) =>
					Effect.gen(function* () {
						if (!answer.ok || !facts.stores) return;
						// a FileRef, or an ingest's stored images
						const created = yield* decodeCreatedFiles(answer.value).pipe(
							Effect.mapError(() =>
								FuselageError.make('corrupt', 'guest', 'a file creation answered an invalid FileRef')
							)
						);
						for (const file of 'images' in created ? created.images : [created])
							createdFiles.add(file.id);
					});
				const checkFiles = (facts: CallFacts) =>
					Effect.gen(function* () {
						for (const id of facts.reads) {
							const found = yield* db.one(Schema.Struct({ field: Schema.String }), {
								text: `SELECT coalesce(field, '') AS field FROM sys_file WHERE id = $1`,
								params: [id]
							});
							if (Option.isNone(found)) return false;
							if (createdFiles.has(id)) continue;
							const field = found.value.field;
							const allowed = field.includes('.')
								? yield* readableFile(
										{ manifest: m, db, read: reads.run, authority, bindings: b },
										id,
										field
									)
								: authority.admin ||
									field === run.automation ||
									authority.automations.includes(field);
							if (!allowed) return false;
						}
						return true;
					});
				/** Which of `ids`, written to the waited model, match the wait's `where`, read as the run's policies. */
				const matching = (on: Extract<WaitOn, { model: string }>, ids: readonly string[]) =>
					Effect.gen(function* () {
						const some = ids.slice(0, LIMITS.page.max);
						const request = yield* ir.read(catalog_of(m), on.model, {
							where: on.where === undefined ? { id: { in: some } } : { and: [{ id: { in: some } }, on.where] },
							select: { id: true },
							limit: some.length
						});
						const output = viewOutput(m, authority, on.model);
						const [page] = yield* readCaller([request.kind === 'read' && output !== undefined ? { ...request, output } : request]);
						const rows = Predicate.isObject(page) && EffectArray.isArray(page['rows']) ? page['rows'] : [];
						return rows.flatMap((row) => (Predicate.isObject(row) && typeof row['id'] === 'string' ? [row['id']] : []));
					});
				/**
				 * `ctx.wait`: answered at once when what it waits on already happened (or, resumed, by what woke the run);
				 * otherwise registered on the running row and the attempt ends (`job.waiting`), the run waiting.
				 */
				const wait = (on: WaitOn) =>
					Effect.gen(function* (): Effect.fn.Return<CrossAnswer, EngineError> {
						if (job === undefined) return cross_failure('invalid_input', 'ctx.wait waits in a queued run only.');
						const until = on.until === undefined ? null : Date.parse(on.until);
						if (until !== null && !Number.isFinite(until))
							return cross_failure('invalid_input', 'ctx.wait: until is not an instant.');
						if ('model' in on && !catalog_of(m).models.has(on.model))
							return cross_failure('invalid_input', `ctx.wait: there is no model '${on.model}'.`);
						const answer = (value: Json): CrossAnswer => ({ ok: true, value });
						const woke = waited !== undefined && replay === waited.journal.length ? waited.woke : undefined;
						if (woke?.kind === 'approval' && 'approval' in on && woke.request === on.approval)
							return answer({ kind: 'approval', request: woke.request, state: woke.state });
						if (woke?.kind === 'event' && 'model' in on) {
							const records = yield* matching(on, woke.records);
							if (records.length > 0) return answer({ kind: 'event', model: on.model, records });
						}
						const at = yield* Clock.currentTimeMillis;
						if (until !== null && until <= at) return answer({ kind: 'time', at: iso(at) });
						// registered before anything is checked: a write or decision from here on is kept for the suspension;
						// what woke this attempt is consumed unless another wake came since
						yield* db.write({
							text: `UPDATE sys_run SET wait = jsonb_build_object('on', $2::jsonb) || CASE WHEN wait->'woke' IS NOT NULL AND wait->'woke' IS DISTINCT FROM $3::jsonb THEN jsonb_build_object('woke', wait->'woke') ELSE '{}'::jsonb END WHERE id = $1 AND state = 'running'`,
							params: [run.id, Schema.encodeSync(WaitOn)(on), woke === undefined ? null : Schema.encodeSync(Woke)(woke)]
						});
						if ('approval' in on) {
							const state = UUID_PATTERN.test(on.approval)
								? yield* db.value(Schema.NullOr(Schema.String), {
										text: 'SELECT state FROM fus_approvals WHERE id = $1::uuid',
										params: [on.approval]
									})
								: null;
							if (state === null) return cross_failure('invalid_input', 'ctx.wait: there is no such approval request.');
							if (state !== 'Pending' && state !== 'ChangesRequested')
								return answer({ kind: 'approval', request: on.approval, state });
						}
						const state: WaitState = { on, now: b.now, journal: [...journal] };
						if (journalBytes > LIMITS.waitBytes || !journalFits(state))
							return cross_failure(
								'overflow',
								`A waiting run keeps at most ${LIMITS.waitBytes / 1_048_576} MiB of the answers it had before the wait.`
							);
						job.suspension = { _tag: 'Waiting', state, due: until };
						return cross_failure('waiting', 'The run waits.');
					});
				/** A facility call, gated by its `facts`; `key` names an infer's session. */
				const facility = (call: FacilityCall, facts: CallFacts, key: string) =>
					Effect.gen(function* (): Effect.fn.Return<CrossAnswer, PortFailure> {
						if (call._tag === 'convert.record')
							return yield* render_record({ manifest: m, render, grants }, call.args, authority, readCaller).pipe(
								Port.call('convert.record', LIMITS.callMs.render)
							);
						const withProfile = call._tag.startsWith('browser.')
							? { ...call, args: [browseProfile, ...call.args] }
							: call;
						if (call._tag === 'ai.sys_1.decide')
							return yield* facilities.dispatch(call).pipe(
								Effect.provideService(DecisionTrace, {
									invocation: `${run.id}:${run.attempts}`,
									run: job === undefined ? null : run.id,
									automation: run.automation
								})
							);
						if (call._tag === 'ai.sys_2.task') {
							if (job === undefined) return TASK_NEEDS_RUN;
							const request = decodeTaskRequest(call.args[0]);
							if (Option.isNone(request))
								return {
									ok: false,
									error: { kind: 'invalid', message: 'task takes { description, prompt, key?, files? }' }
								};
							let taskFiles: readonly Json[] | undefined;
							const givenFiles = request.value.files ?? [];
							if (givenFiles.length > 0) {
								const ids = [...new Set(givenFiles.map((f) => f.id))];
								const stored = yield* db
									.rows(
										Schema.Struct({
											id: Schema.String,
											name: Schema.String,
											mime: Schema.String,
											size: Schema.Number,
											field: Schema.String
										}),
										{
											text: 'SELECT id, name, mime, size, field FROM sys_file WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))',
											params: [JSON.stringify(ids)]
										}
									)
									.pipe(Effect.result);
								if (Result.isFailure(stored)) return failure(stored.failure);
								const byId = new Map(stored.success.map((row) => [row.id, row]));
								const resolved: Json[] = [];
								for (const id of ids) {
									const row = byId.get(id);
									if (row === undefined)
										return {
											ok: false,
											error: { kind: 'invalid', message: `No stored file '${id}'.` }
										};
									const allowed = yield* readableFile(
										{ manifest: m, db, read: readCaller, authority, bindings: b },
										row.id,
										row.field
									).pipe(Effect.result);
									if (Result.isFailure(allowed)) return failure(allowed.failure);
									if (!allowed.success)
										return {
											ok: false,
											error: { kind: 'invalid', message: `This automation cannot read file '${id}'.` }
										};
									resolved.push({ id: row.id, name: row.name, mime: row.mime, bytes: row.size });
								}
								taskFiles = resolved;
							}
							// the call site names the task, so a retried attempt starts nothing twice
							const conversation = yield* turns
								.task({
									description: request.value.description,
									prompt: request.value.prompt,
									...(request.value.key === undefined ? {} : { key: request.value.key }),
									...(taskFiles === undefined ? {} : { files: taskFiles }),
									run: `${run.id}:${key.slice(key.indexOf(':') + 1)}`,
									policies: authority.policies
								})
								.pipe(Effect.result);
							if (Result.isSuccess(conversation))
								return { ok: true, value: { conversation: conversation.success } };
							if (
								conversation.failure._tag === 'FuselageError' &&
								conversation.failure.code === 'forbidden'
							)
								return {
									ok: false,
									error: {
										kind: 'unavailable',
										facility: 'ai.sys_2.task',
										reason: conversation.failure.message
									}
								};
							return failure(conversation.failure);
						}
						if (call._tag !== 'ai.sys_2.infer') return yield* facilities.dispatch(withProfile);
						const names = [...new Set(facts.tools ?? [])];
						const host_tools = agentHost.host_tools;
						const hosted =
							typeof host_tools === 'function'
								? yield* Port.attempt('host_tools', () => host_tools(authority, { run: run.id }))
								: (host_tools ?? []);
						// `read`: workspace records as the run's policies, through the agent's own read tool
						const reader =
							names.includes('read') && m.automations[run.automation] !== undefined
								? readInferTool({
										engine: { manifest: m, read: (requests) => readCaller(requests) },
										authority,
										bindings: b
									})
								: undefined;
						const records: InferTool[] = reader === undefined ? [] : [reader];
						// Fail-closed Gate 1: every host tool lent to `ctx.ai.sys_2.infer` must be explicitly granted by policy
						// (never an admin wildcard), strictly read-only, non-confirmable, and non-authoring.
						const isInferSafeHostTool = (tool: (typeof hosted)[number]): boolean =>
							tool.read_only === true &&
							tool.confirm === undefined &&
							tool.studio === undefined &&
							tool.behavior.source_edit !== true;
						const safeHosted = hosted.filter(isInferSafeHostTool);
						const missing = names.find((name) =>
							name === 'read'
								? reader === undefined
								: !authority.capabilities.tools.includes(name) ||
									!safeHosted.some((tool) => tool.name === name)
						);
						if (missing !== undefined) {
							const blockedUnsafe =
								missing !== 'read' &&
								hosted.some((tool) => tool.name === missing && !isInferSafeHostTool(tool));
							return {
								ok: false,
								error: {
									kind: 'unavailable',
									facility: `tool ${missing}`,
									reason:
										missing === 'read'
											? "'read' needs an automation's policies that grant a read"
											: blockedUnsafe
												? `'${missing}' cannot run inside ai.infer: only read-only, non-confirmable, non-authoring tools are permitted`
												: `'${missing}' is not a host tool this run's policies name`
								}
							} satisfies CrossAnswer;
						}
						// one browsing session per inference: inferences side by side in one run never share a page
						const session = stableId('infer', key);
						const tools: InferTool[] = safeHosted
							.filter((tool) => names.includes(tool.name))
							.map((tool) => ({
								name: tool.name,
								description: tool.description,
								input: tool.input,
								behavior: tool.behavior,
								call: (input) =>
									Effect.gen(function* () {
										const callId = yield* crypto.uuidV7();
										return yield* Port.attempt(`tool ${tool.name}`, (signal) =>
											tool.call(
												input,
												{
													actor: authority.actor,
													conversation: `${run.id}:${session}`,
													turn: run.id,
													call_id: callId,
													attach: () => {}
												},
												signal
											)
										);
									})
							}));
						// each tool step is one `infer.tool` event on the run (what it read, searched, opened or edited), as
						// `decision.made` traces a sys_1 call: the run's own record of the research it did
						const recorded = (name: string, input: Json, error?: string) =>
							Effect.gen(function* () {
								yield* logs.write({
									at: new Date(yield* Clock.currentTimeMillis).toISOString(),
									severity: error === undefined ? 'info' : 'warn',
									event: 'infer.tool',
									invocation: `${run.id}:${run.attempts}`,
									run: job === undefined ? null : run.id,
									conversation: null,
									turn: null,
									attributes: {
										automation: run.automation,
										tool: name,
										input: JSON.stringify(input).slice(0, 500),
										...(error === undefined ? {} : { error })
									}
								});
							}).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
						const traced = (tool: InferTool): InferTool => ({
							...tool,
							call: (input) =>
								tool
									.call(input)
									.pipe(
										Effect.onExit((exit) =>
											recorded(
												tool.name,
												input,
												Exit.isFailure(exit)
													? Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.message
													: undefined
											)
										)
									)
						});
						// the inference's whole transcript is a conversation of its own, as an agent's is: labelled, read-only, for
						// administrators (the run's own `session` names it)
						const named = decodeNamedInfer(call.args[0]);
						const label = Option.isSome(named) ? named.value.label : undefined;
						if (job !== undefined) yield* db
							.write({
								text: "INSERT INTO sys_conversation (id, title, run, status, model) VALUES ($1, $2, $3, 'running', $4) ON CONFLICT (id) DO UPDATE SET status = 'running', updated_at = now()",
								params: [
									session,
									label === undefined ? run.automation : `${run.automation} · ${label}`,
									run.id,
									(Option.isSome(named) ? named.value.model : undefined) ?? 'default'
								]
							})
							.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
						// a tool row carries the call's input as the panel shows a step (its query, address or path), as an
						// agent's does; the model's own messages keep it once, in its call
						const asked = new Map<string, string>(), parents = new Map<string, string>();
						const transcribe = (message: AiMessage, index: number, behavior: ToolBehavior) => {
							// the message's content decoded as a transcript row's, by its role
							const step =
									message.role === 'tool'
										? Option.getOrUndefined(stepOf(message.content))
										: undefined,
								words =
									message.role === 'tool'
										? undefined
										: Option.getOrUndefined(saidOf(message.content));
							if (typeof words === 'object' && words !== null)
								for (const c of words.toolCalls ?? []) { asked.set(c.id, JSON.stringify(c.input)); parents.set(c.id, stableId(session, String(index))); }
							const args = step === undefined ? undefined : asked.get(step.id);
							const parent = step === undefined ? undefined : parents.get(step.id);
							if (message.role === 'tool' && (step === undefined || parent === undefined)) return Effect.logWarning('An inference tool result has no valid assistant call.');
							const content: Json = step === undefined ? message.content : { ...step, behavior, ...(args === undefined ? {} : { args }), ...(parent === undefined ? {} : { assistant: parent }) };
							const text =
								typeof words === 'string'
									? words
									: typeof words === 'object' && words?.text !== undefined
										? words.text
										: JSON.stringify(content);
							return db
								.write({
									text: "INSERT INTO sys_message (id, conversation, role, content, text, preview, mode, author) VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'agent', $7) ON CONFLICT (id) DO NOTHING",
									// the automation asked: its prompt is written by it, as a member writes theirs
									params: [
										stableId(session, String(index)),
										session,
										message.role,
										// a prompt is a bare string: encoded, it is JSON like every other content
										JSON.stringify(content),
										text,
										preview(text),
										message.role === 'user' ? run.automation : null
									]
								})
								.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
						};
						return yield* infer_facility(ai, {
							load: facilities.fileLoader,
							...(Option.isSome(guestIsolates) ? { guest: guestIsolates.value } : {}),
							...(agentHost.codeModeLinter === undefined ? {} : { linter: agentHost.codeModeLinter }),
							onDraft: recorded,
							...(job === undefined ? {} : { onMessage: transcribe })
						})(call, [...records, ...tools].map(traced)).pipe(
							Effect.ensuring(
								job === undefined
									? Effect.void
									: db
											.write({
												text: "UPDATE sys_conversation SET status = 'idle', updated_at = now() WHERE id = $1",
												params: [session]
											})
											.pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
							)
						);
					}).pipe(
						Effect.catch((error) =>
							Effect.succeed({
								ok: false,
								error:
									error._tag === 'Unavailable'
										? { kind: 'unavailable', facility: error.facility, reason: error.reason }
										: { kind: error.kind, message: error.message }
							} satisfies CrossAnswer)
						)
					);
				let selfScheduled = 0;
				let scanBatches = 0;
				const crossing = (
					call: Exclude<
						CrossCall,
						{
							_tag: 'read';
						}
					>
				): Effect.Effect<CrossAnswer, EngineError> => {
					const work = Effect.gen(function* (): Effect.fn.Return<CrossAnswer, EngineError> {
						if (job?.stopped() === true) return cross_failure('stopped', 'The run was stopped.');
						if (job?.suspension?._tag === 'Waiting') return cross_failure('waiting', 'The run waits.');
						if (job?.suspension?._tag === 'Continued') return cross_failure('continued', 'The run yielded to continue its scan.');
						if ((EFFECTS.has(call._tag) || call._tag.startsWith('ai.')) && !(yield* record))
							return cross_failure('stopped', 'This cron slot already ran.');
						switch (call._tag) {
							case 'wait': {
								const on = decodeWaitOn(call.on);
								return Option.isNone(on)
									? cross_failure('invalid_input', 'ctx.wait takes { until }, { model, where?, verbs?, until? } or { approval, until? }.')
									: yield* wait(on.value);
							}
							case 'progress': {
								if (job === undefined) return { ok: true, value: null };
								const decoded = yield* decodeProgressInput(call.progress).pipe(
									Effect.mapError(() =>
										FuselageError.make(
											'invalid_input',
											'guest',
											'progress takes { ratio?: 0..1, text?: string }'
										)
									)
								);
								const c = new Chain();
								runPiece(c, 'progressed', `UPDATE sys_run SET progress = CASE WHEN state = 'running' THEN coalesce(progress, '{}'::jsonb) || ${c.p({
										ratio: decoded.ratio ?? null,
										text: decoded.text?.slice(0, 500) ?? null
									})}::jsonb ELSE progress END WHERE id IN (SELECT jsonb_array_elements_text(${c.p(job.ids)}::jsonb))`);
								const result = yield* nativeCommit(db.write, live.publish, c, CapturedResult);
								if (result.captured.some((row) => row.new?.['state'] === 'stopped')) {
									job.stop();
									return cross_failure('stopped', 'The run was stopped.');
								}
								// A progress checkpoint marks a completed work item in a long batch: give the next item its own CPU unit.
								yield* (yield* RunUnits).next();
								return { ok: true, value: null };
							}
							case 'scan.checkpoint': {
								// Chunk-scoped readGuards: clear prior batch read fingerprints so long scans stay O(1) in guard count.
								priorReads.reset();
								if (job === undefined) return { ok: true, value: { yield: false } };
								if (call.checkpoint !== undefined) {
									const c = new Chain();
									runPiece(
										c,
										'scan_checkpoint',
										`UPDATE sys_run SET progress = CASE WHEN state = 'running' THEN coalesce(progress, '{}'::jsonb) || jsonb_build_object('$scan', ${c.p(call.checkpoint)}::jsonb) ELSE progress END WHERE id IN (SELECT jsonb_array_elements_text(${c.p(job.ids)}::jsonb))`
									);
									const result = yield* nativeCommit(db.write, live.publish, c, CapturedResult);
									if (result.captured.some((row) => row.new?.['state'] === 'stopped')) {
										job.stop();
										return cross_failure('stopped', 'The run was stopped.');
									}
								}
								yield* (yield* RunUnits).next();
								scanBatches++;
								if (call.more === true && scanBatches >= LIMITS.scanContinuationBatches) {
									job.suspension = { _tag: 'Continued' };
									return { ok: true, value: { yield: true } };
								}
								return { ok: true, value: { yield: false } };
							}
							case 'act': {
								yield* checkStarter();
								const proposed = keyOf('act', 'act', { acts: acts_json(call.acts), outputs: call.outputs });
								const key = call.options.key ?? proposed;
								const observedRead = priorReads.snapshot();
								const guards = observedRead.guards;
								const result = yield* calls.acts({
									name: 'act',
									acts: call.acts,
									outputs: call.outputs,
									...(guards.fingerprints.length === 0 && guards.inconsistent !== true ? {} : { readGuards: guards }),
									key,
									issuedAt: b.now,
									authority,
									bindings: b,
									invocationId: key,
									from: 'Server'
								});
								if (call.acts.some((act) => identityModels.has(act.model)))
									verifiedStarter = undefined;
								if (result.readGuardsConsumed === true) priorReads.consume(observedRead.generation);
								return { ok: true, value: result.outcome };
							}
							case 'schedule': {
								const target = m.automations[call.automation];
								if (target === undefined || target.mode === 'call')
									return cross_failure('invalid_input', `no automation '${call.automation}'`);
								// code schedules without a start grant: `automations` admits manual starts only
								// `{ var }`: a time expression over `now` and `today` (`now + minutes(1)`), read where the run starts it
								const when = call.at;
								const at =
									when === undefined
										? now
										: typeof when === 'string'
											? Date.parse(when)
											: Result.match(
													Result.try(() => materialize(when, bindingsAt(now, m.workspace.tz))),
													{
														onSuccess: (v) => (typeof v === 'string' ? Date.parse(v) : Number.NaN),
														onFailure: () => Number.NaN
													}
												);
								if (!Number.isFinite(at))
									return cross_failure('invalid_input', 'schedule: at is not an instant');
								// At most one self-continuation a bucket or more ahead keeps its depth (a periodic pass);
								// any second self-schedule or immediate schedule increments depth so fan-out loops end at writeDepth.
								const isSingleSelfContinuation =
									selfScheduled === 0 && call.automation === run.automation && at - now >= BUCKET_MS;
								if (call.automation === run.automation) selfScheduled++;
								const depth = isSingleSelfContinuation ? run.depth : run.depth + 1;
								if (depth > LIMITS.writeDepth)
									return cross_failure('depth', `Runs chain at most ${LIMITS.writeDepth} deep.`);
								const due = iso(schedule_due_at(now, at, call.precision ?? 'bucket')),
									runKey = call.key,
									conflict = call.conflict ?? 'replace';
								const value = yield* effect(
									(c) => {
										const queued = enqueue(
											c,
											[
												{
													automation: call.automation,
													input: call.input,
													due_at: due,
													...(runKey === undefined ? {} : { key: runKey }),
													cause: 'schedule',
													depth,
													actor: actor_ref(holder.actor),
													starter: starterOf(run, holder),
													trigger: scheduledBy(m, run, job !== undefined)
												}
											],
											{ when: GATED, conflict }
										);
										c.cte('scheduled', `SELECT id FROM ${queued}`);
									},
									(c) =>
										runKey !== undefined && conflict === 'keep'
											? `jsonb_build_object('id', coalesce((SELECT id FROM scheduled), (SELECT id FROM sys_run WHERE automation = ${c.p(call.automation)} AND key = ${c.p(runKey)} AND state = 'queued' LIMIT 1)), 'automation', ${c.p(call.automation)}::text)`
											: `jsonb_build_object('id', (SELECT id FROM scheduled), 'automation', ${c.p(call.automation)}::text)`
								);
								job?.dues.push(Date.parse(due));
								return { ok: true, value };
							}
							case 'unschedule': {
								const target = m.automations[call.automation];
								if (target === undefined || target.mode === 'call')
									return cross_failure('invalid_input', `no automation '${call.automation}'`);
								const value = yield* effect(
									(c) => {
										const gone = cancelKeyed(c, call.automation, call.key, GATED);
										c.cte('cancelled', `SELECT id FROM ${gone}`);
									},
									() => `jsonb_build_object('cancelled', EXISTS (SELECT 1 FROM cancelled))`
								);
								if (job !== undefined && Predicate.isObject(value) && value['cancelled'] === true)
									job.cancelled = true;
								return { ok: true, value };
							}
							case 'wake': {
								if (job === undefined || modelEffect !== undefined)
									return cross_failure('invalid_input', 'ctx.wake wakes a job automation only.');
								const target = m.automations[run.automation];
								if (target === undefined || target.mode === 'call')
									return cross_failure('invalid_input', 'ctx.wake wakes a job automation only.');
								const scopeKey = call.key ?? null;
								const mapKey = scopeKey === null ? '' : `k:${scopeKey}`;
								if (call.at === null) {
									job.wakes.set(mapKey, { key: scopeKey, at: null, input: {}, conflict: 'replace' });
									return { ok: true, value: null };
								}
								const when = call.at;
								const at =
									typeof when === 'string'
										? Date.parse(when)
										: Result.match(
												Result.try(() => materialize(when, bindingsAt(now, m.workspace.tz))),
												{
													onSuccess: (v) => (typeof v === 'string' ? Date.parse(v) : Number.NaN),
													onFailure: () => Number.NaN
												}
											);
								if (!Number.isFinite(at))
									return cross_failure('invalid_input', 'wake: at is not an instant');
								let wakeInput: Json = {};
								if (target.input !== undefined) {
									const rawInput = call.input === undefined || call.input === null ? {} : call.input;
									const decoded = decodeAutomationInput(
										target.input,
										withInputDefaults(target.input, rawInput, bindingsAt(now, m.workspace.tz))
									);
									if (decoded.problems.length > 0)
										return cross_failure(
											'invalid_input',
											`wake: ${decoded.problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`
										);
									wakeInput = decoded.value ?? {};
								} else if (
									call.input !== undefined &&
									call.input !== null &&
									(!Predicate.isObject(call.input) || Object.keys(call.input).length > 0)
								) {
									return cross_failure('invalid_input', 'wake: this automation takes no input');
								}
								job.wakes.set(mapKey, {
									key: scopeKey,
									at,
									input: wakeInput,
									conflict: call.conflict ?? 'replace'
								});
								return { ok: true, value: null };
							}
							case 'notify': {
								const key = keyOf('notify', '', call.notices);
								const event = job?.event;
								const approval = event?.kind === 'approval' ? event : undefined;
								const approvers = approval === undefined ? [] : yield* db.rows(Schema.Struct({ id: Schema.String }), {
									text: `SELECT u.id FROM fus_approvals a JOIN sys_user u ON
									(a.route -> 'steps' -> a.step -> 'users' ? u.id OR
									EXISTS (SELECT 1 FROM unnest(${memberTeams(m.workspace, "$2")}) AS holder(team) WHERE a.route -> 'steps' -> a.step -> 'teams' ? holder.team))
									WHERE a.id = $1::uuid AND a.state = 'Pending' AND u.active AND u.kind = 'staff'
									AND a.requestor <> 'member:' || u.id AND a.requestor_user IS DISTINCT FROM u.id`,
									params: [approval.request, ...(m.workspace.memberships === undefined ? [] : [iso(yield* Clock.currentTimeMillis)])]
								});
								const first = approval?.records[0];
								const bins = call.bins ?? [];
								const many = decodeJsonArray(call.notices);
								const notices: Json = Option.isSome(many)
									? yield* Effect.forEach(many.value, (notice) => hold(notice, bins, NOTICE_DELIVER))
									: yield* hold(call.notices, bins, NOTICE_DELIVER);
								const rows = yield* noticeRows(notices, {
									manifest: m,
									id: key,
									...(modelEffect === undefined || first === undefined ? {} : { link: { model: modelEffect.model, id: first.id } }),
									...(approval === undefined ? {} : { approval: {
										requester: approval.requester,
										approvers: { teams: [], users: approvers.map((user) => user.id) }
									} })
								}).pipe(Effect.provideService(TenantDb, db));
								const teams = teamPolicies(yield* teamGraph(db));
								// a large batch as bounded statements of one transaction
								const answers = yield* nativeCommits(db.transaction, live.publish,
									chunked(rows).map((chunk) => {
										const c = new Chain();
										c.cte('idem', 'SELECT 1 AS active');
										noticeInsert(c, 'n', chunk, b.now, undefined, teams, m.workspace.signup?.policies, m.workspace);
										return c;
									}),
									Schema.Struct({
										...CapturedResult.fields,
										unaddressed: Schema.Array(Schema.String),
										channels: Schema.Array(Schema.String),
										next_due: Schema.NullOr(Schema.String)
									}),
									(c) => `(SELECT coalesce(jsonb_agg(title), '[]'::jsonb) FROM n_to WHERE member IS NULL AND coalesce("to"->>'channel', 'inbox') = 'inbox') AS unaddressed,
									(SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM n_to WHERE member IS NULL AND "to"->>'channel' <> 'inbox') AS channels,
									(${next_due(c)})::text AS next_due`
								);
								yield* Effect.forEach(answers, (answer) => (answer.next_due === null ? Effect.void : wake.at(answer.next_due)), { discard: true });
								for (const title of answers.flatMap((answer) => answer.unaddressed))
									job?.warnings.push(`notify: '${title}' reached no member`);
								// the messages its channel deliveries will queue, by the ids that delivery gives them
								const channels = answers.flatMap((answer) => answer.channels);
								const { sends } = channels.length > 0 ? yield* notice_sends(m, db, channels, activation.public_url) : { sends: [] };
								return { ok: true, value: { messages: sends.map((sent) => sent.id) } };
							}
							case 'send': {
								if (call.to === null)
									return cross_failure('invalid_input', 'ctx.send names its connection or instance');
								const message = yield* hold(call.message, call.bins ?? [], DELIVER);
								const prepared = yield* prepareSend(m, db, call.to, message, crypto);
								if ('error' in prepared) return cross_failure('invalid_input', prepared.error);
								const id = yield* newId;
								const value = yield* effect(
									(c) => {
										const sent = sendPiece(c, { ...prepared, id }, b.now, true);
										c.cte('sent', `SELECT id FROM ${sent}`);
									},
									() => 'to_jsonb((SELECT id FROM sent))'
								);
								return { ok: true, value };
							}
							case 'request': {
								if (call.to === null)
									return cross_failure('invalid_input', 'ctx.request names its connection or instance');
								return yield* instanceRequest(
									{ manifest: m, db, links: drivers },
									call.to,
									call.operation
								);
							}
							case 'file.emit':
								return cross_failure('unsupported', 'file.emit is only available in file sync exports.');
							default: {
								const facts = factsOf(call);
								if (facts.stores && !(yield* record))
									return cross_failure('stopped', 'This cron slot already ran.');
								if (!(yield* checkFiles(facts)))
									return {
										ok: false,
										error: { kind: 'invalid', message: 'this run cannot read file' }
									};
								// External host I/O steps (embeddings, image inspection, System 1, web/browser) each get a fresh CPU unit.
								if (job !== undefined && STEPPED_FACILITIES.has(call._tag)) yield* (yield* RunUnits).next();
								// an inference's session is per attempt: a rerun's transcript is its own
								const got = yield* facility(call, facts, `${run.attempts}:${keyOf(call._tag, '', call.args)}`);
								yield* rememberFile(facts, got);
								return got;
							}
						}
					});
					return call._tag === 'act' ? writeLane.withPermit(work) : work;
				};
				return yield* guest
					.invoke(
						{
							id: `${run.id}:${run.attempts}`,
							...(job === undefined ? {} : { run: run.id }),
							kind: modelEffect === undefined ? 'automation' : 'effect',
							target: run.automation,
							input:
								modelEffect === undefined
									? withInputDefaults(m.automations[run.automation]?.input, input, b)
									: input,
							ctx: {
								...(job?.event === undefined ? {} : { event: job.event }),
								actor: holder.actor,
								now: b.now,
								today: b.today,
								tz: b.tz,
								seed: run.id,
								attempt: run.attempts,
								...(restoredScan === undefined ? {} : { $scan: restoredScan }),
								...(modelEffect === undefined &&
								m.automations[run.automation] !== undefined
									? {
											run: {
												...(job === undefined ? {} : { id: run.id }),
												// a run enqueued with no trigger (a seed pack's start) reads as the system's schedule
												trigger: run.trigger ?? { kind: 'system' as const, cause: 'schedule' as const }
											}
										}
									: {})
							},
							budget: {
								crossings: LIMITS.crossings.automation,
								readBytes: LIMITS.readBytes
							}
						},
						{
							cross: (all) =>
								Effect.gen(function* () {
									// resumed: the crossings before the wait answer from the journal, in order
									const old: CrossAnswer[] = [];
									for (const call of all) {
										const entry = waited?.journal[replay];
										const answer = waited === undefined ? undefined : replayed(waited.journal, replay, call);
										if (answer === undefined || entry === undefined) break;
										if (answer === 'diverged')
											return all.map(() =>
												cross_failure('diverged', 'The run changed since it waited: its calls before the wait are not the ones it made.')
											);
										journal.push(entry);
										replay++;
										old.push(answer);
										if (isFacility(call)) yield* rememberFile(factsOf(call), answer);
									}
									const batch = all.slice(old.length);
									const requests = batch.flatMap((call) =>
										call._tag === 'read' ? [call.read] : []
									);
									const answers = yield* readCaller(requests).pipe(
													Effect.map((values) =>
														values.map((value): CrossAnswer => ({ ok: true, value }))
													),
													Effect.catch((error): Effect.Effect<readonly CrossAnswer[]> =>
														Effect.succeed(requests.map(() => failure(error)))
													)
												);
									let index = 0;
									const fresh = yield* Effect.forEach(batch, (call): Effect.Effect<CrossAnswer> =>
										(call._tag === 'read'
											? Effect.succeed(
													answers[index++] ?? cross_failure('internal', 'the read returned no answer')
												)
											: crossing(call).pipe(
													Effect.catch((error) => Effect.succeed(failure(error))),
													(work) => job === undefined ? work : Effect.raceFirst(work, Deferred.await(job.halt).pipe(Effect.as(cross_failure('stopped', 'The run was stopped.'))))
												)
										).pipe(
											// a job's crossings are journaled until it waits, so a later attempt can answer them again
											Effect.tap((answer) =>
												Effect.sync(() => {
													if (job === undefined || job.suspension?._tag === 'Waiting' || journalBytes > LIMITS.waitBytes) return;
													const entry = journalEntry(call, answer);
													journalBytes += entry.a.length + (entry.b?.reduce((sum, b) => sum + b.length, 0) ?? 0);
													journal.push(entry);
												})
											)
										)
									);
									return [...old, ...fresh];
								}).pipe(
									// a journaled file answer that no longer decodes fails the whole batch
									Effect.catch((error) => Effect.succeed(all.map(() => failure(error))))
								)
						}
					);
			}).pipe(Effect.scoped);
	const execute = Effect.fn('Automations.callBody')(function* (automation: string, input: Json, trigger?: RunTrigger): Effect.fn.Return<Outcome, EngineError> {
		const spec = m.automations[automation];
		if (spec === undefined || spec.mode !== 'call')
			return yield* Effect.fail(FuselageError.make('invalid_input', 'admission', `'${automation}' is not a call-mode automation.`));
		const decoded = decodeAutomationInput(spec.input, input);
		if (decoded.problems.length > 0) return yield* Effect.fail(FuselageError.make('invalid_input', 'decode', decoded.problems.map((problem) => `${problem.path}: ${problem.message}`).join('; ')));
		input = decoded.value ?? null;
		const id = yield* newId;
		const holder: Holder = { actor: { kind: 'system', run: id, by: { automation } }, policies: spec.policies, admin: false };
		const outcome = yield* invoke({ id, automation, input, cause: 'start', depth: 0, attempts: 1, starter: null, ...(trigger === undefined ? {} : { trigger }) }, holder, input);
		if (outcome.kind === 'failed') return yield* Effect.fail(outcome.error);
		if (outcome.kind === 'refused')
			return yield* decodeWriteOutcome({ ...outcome, code: outcome.code ?? 'refused' }).pipe(Effect.mapError((error) => FuselageError.make('corrupt', 'guest', error.message, error)));
		return { kind: 'committed' as const, output: yield* decodeOutput(m, spec.output, outcome.output), records: [] };
	});
	const callBody = Effect.fn('Automations.callBodyAdmission')(function* (request: AutomationRequest): Effect.fn.Return<Outcome, EngineError> {
		const spec = m.automations[request.automation];
		if (spec === undefined || spec.mode !== 'call')
			return yield* Effect.fail(FuselageError.make('invalid_input', 'admission', `'${request.automation}' is not a call-mode automation.`));
		const admitted = yield* calls.admitAutomation({ ...request, inputs: [request.input] });
		if ('kind' in admitted) return admitted;
		const input = admitted[0];
		if (input === undefined) return yield* Effect.fail(FuselageError.make('internal', 'admission', 'The admitted call has no input.'));
		return yield* execute(request.automation, input, triggerOf(request.authority, request.agent ?? request.authority.agent));
	});
	const call = Effect.fn('Automations.call')(function* (request: AutomationRequest) {
		const id = yield* newId;
		return yield* Effect.acquireUseRelease(
			Effect.sync(() => { if (parking.parked) return false; parking.enter(id); return true; }),
			(entered): Effect.Effect<Outcome, EngineError> => entered ? callBody(request) : Effect.succeed({ kind: 'refused', code: 'release_changed', message: 'The workspace is switching release; try again.' }),
			(entered) => Effect.sync(() => { if (entered) parking.leave(id); })
		);
	});
	return { invoke, call, park: parking.park };
}));
