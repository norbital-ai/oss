// Structured decisions: one schema at each boundary and one persisted event per call; the host meters at its facility.
import { Clock, Context, Effect, Layer, Predicate, Result, Schema } from 'effect';
import * as EffectArray from 'effect/Array';
import type { Json } from '../decl/values.ts';
import type { DecisionEntry, DecisionQuestion, DecisionState } from '../decl/runtime/facilities.ts';
import {
	answer_criteria,
	DECISION_CALL_MS,
	decision_images,
	type DecisionRequest,
	type DecisionResult,
	FacilityFailure,
	Port,
	uuidv7
} from '@norbital-ai/host-api';
import { type Authority, type Bindings, type FacilityError, port_failure } from './contracts.ts';
import type { EngineManifest } from './manifest.ts';
import { type TenantDbShape } from './db/tenant-db.ts';
import { Origin, madeBy } from './log.ts';
import { Ai, Logs } from './ports.ts';
import { Decisions, type DecisionUse, type ReadsShape, type ShapeOf } from './services.ts';
import { catalog_of } from './access/pred.ts';
import { exposed, grantedArms, queriesOf } from './access/authority.ts';
import { clip } from './agent/schema.ts';
import { RunOutputRow, readsRunResult } from './runs/rows.ts';
import { outputFiles } from './runs/output-files.ts';
import * as ir from '../protocol/reads.ts';
import {
	advanceFileReadGrant,
	admitFileWrite,
	extractFileRefIds,
	isDecisionFailure,
	isFileRef,
	mergeAccessVerdicts,
	planFileReadRoute
} from './decision.kernel.ts';
import {
	boundFilesSql,
	broughtBySql,
	holdersOfEachSql,
	holdersOfSql,
	notifiedSql,
	ownFilesSql,
	runsHoldingSql,
	sharedSql,
	storedFilesSql
} from './decision.sql.ts';

export type { DecisionEntry, DecisionQuestion, DecisionState };
/** Every `FileRef` id a value names. */
const fileIds = (value: unknown): readonly string[] =>
	isFileRef(value) ? [value.id] : extractFileRefIds(value);

export const ask = Effect.fn('Decisions.ask')(function* (
	ai: ShapeOf<typeof Ai>,
	request: DecisionRequest,
	ms: number = DECISION_CALL_MS
) {
	if (fileIds(request).length > 0)
		return yield* Effect.fail(
			new FacilityFailure({
				kind: 'invalid',
				message:
					'sys_1 requires resolved content: pass inline images or extracted text, never a stored FileRef'
			})
		);
	yield* decision_images(request.state);
	const result = yield* ai
		.ask(request)
		.pipe(
			Port.call('sys_1', Math.min(ms, DECISION_CALL_MS), 'sys_1 did not answer within its wall')
		);
	return yield* Schema.decodeUnknownEffect(answer_criteria(request))(result).pipe(
		Effect.mapError((error) => new FacilityFailure({ kind: 'invalid', message: error.message }))
	);
});
export const failed = (result: DecisionResult | FacilityError): result is FacilityError =>
	isDecisionFailure(result);
const clipState = (value: Json): Json =>
	typeof value === 'string'
		? clip(value)
		: Array.isArray(value)
			? value.map(clipState)
			: value !== null && typeof value === 'object'
				? Predicate.isObject(value) && 'type' in value && value['type'] === 'image_url'
					? { type: 'image_url', image_url: { url: '[image bytes omitted]' } }
					: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clipState(item)]))
				: value;
export const decisionEvent = (
	use: DecisionUse,
	request: DecisionRequest,
	result: DecisionResult | FacilityError
): { readonly [key: string]: Json } => ({
	use,
	system: 1,
	state: clipState(request.state),
	questions: Object.keys(request.questions),
	...(failed(result)
		? {
				error: result.kind,
				...(result.kind === 'unavailable' || result.status === undefined
					? {}
					: { status: result.status })
			}
		: {
				answers: clipState(result.answers),
				cost_usd: result.cost_usd,
				provider: result.provider,
				...(result.model === undefined ? {} : { model: result.model }),
				...(result.call === undefined ? {} : { call: result.call }),
				...(result.tokens === undefined ? {} : { tokens: result.tokens })
			})
});
/** Same retained AI resource observation as inference; decision.made remains the detailed decision trace. */
export const decisionUsage = Effect.fn('Decisions.usage')(function* (
	logs: Logs['Service'],
	use: DecisionUse,
	request: DecisionRequest,
	result: DecisionResult | FacilityError,
	duration_ms: number
) {
	const bad = failed(result);
	yield* logs.write({
		severity: bad ? 'warn' : 'info',
		event: 'ai.call',
		attributes: {
			system: 1,
			category: 'decisions',
			use,
			duration_ms,
			questionCount: Object.keys(request.questions).length,
			requestBytes: new TextEncoder().encode(JSON.stringify(request)).byteLength,
			call: bad ? null : (result.call ?? null),
			model: bad ? null : (result.model ?? result.provider),
			provider: bad ? null : result.provider,
			input: bad ? null : (result.tokens?.input ?? null),
			output: bad ? null : (result.tokens?.output ?? null),
			cached: null,
			reasoning: null,
			cost: bad ? null : result.cost_usd,
			settlement: bad || result.call === undefined ? 'attention' : 'pending',
			...(bad ? { error: result.kind } : {})
		}
	});
});
/** One `sys_1` call and its two log lines; `logged` is the state its event keeps, where the whole is too long to. */
export const decide = Effect.fn('Decisions.decide')(function* (
	{ ai, logs }: { readonly ai: ShapeOf<typeof Ai>; readonly logs: Logs['Service'] },
	use: DecisionUse,
	request: DecisionRequest,
	{
		ms,
		logged = request.state
	}: { readonly ms?: number; readonly logged?: DecisionRequest['state'] } = {}
) {
	const started = yield* Clock.currentTimeMillis;
	const result = yield* Effect.result(ask(ai, request, ms));
	const event = Result.isSuccess(result) ? result.success : port_failure(result.failure);
	const origin = yield* Origin,
		// a decision outside any run or turn is its own invocation, its two lines one
		invocation = origin.invocation ?? uuidv7();
	yield* Effect.andThen(
		decisionUsage(logs, use, request, event, (yield* Clock.currentTimeMillis) - started),
		logs.write({
			severity: Result.isSuccess(result) ? 'info' : 'warn',
			event: 'decision.made',
			attributes: decisionEvent(use, { ...request, state: logged }, event)
		})
	).pipe(madeBy({ ...origin, invocation }));
	return yield* Effect.fromResult(result);
});
export const DecisionsLive = Layer.effect(
	Decisions,
	Effect.gen(function* () {
		const ports = { ai: yield* Ai, logs: yield* Logs };
		return Decisions.of({ decide: (use, request) => decide(ports, use, request) });
	})
);

/** Who reads or writes a stored file, and how: the caller's authority and reader. */
type FileReader = {
	manifest: EngineManifest;
	db: TenantDbShape;
	read: ReadsShape['run'];
	authority: Authority;
	bindings: Bindings;
};
/** The runs of an automation one statement reads while looking for those whose output holds a file. */
const RUN_PAGE = 100;

/**
 * Which of stored files `ids`, all of `owner`, `authority` may read, as `GET /__fuselage/files/<id>` checks one: an
 * administrator, or a row holding it in its model's file field that a query the caller holds reads.
 * A conversation's file (`sys_conversation.inputs` / `outputs`) is its uploader's, and then the conversation's: its owner, a member who
 * posted in it (in the app or as a linked envoy sender), and staff for an instance's conversation. Filed into a record (an
 * envoy's photo), it is also that record's: whoever reads it there, as for any file field.
 * Every check covers all of `ids` at once: one statement per `(model, field)` pair, one batch of reads.
 */
export const readableFiles = Effect.fn('Decisions.readableFiles')(function* (
	o: FileReader,
	ids: readonly string[],
	owner: string
) {
	let left: ReadonlySet<string> = new Set(ids);
	let readable: ReadonlySet<string> = new Set();
	/** Moves `found` from the files left to judge to the readable ones; whether any are left. */
	const grant = (found: Iterable<string>) => {
		const next = advanceFileReadGrant(left, readable, found);
		left = next.left;
		readable = next.readable;
		return next.remaining;
	};
	const unjudged = () => JSON.stringify([...left]);
	if (left.size === 0) return readable;
	if (o.authority.actor.kind === 'member') {
		const notified = yield* o.db.rows(
			Schema.Struct({ id: Schema.String }),
			notifiedSql(o.authority.actor.id, unjudged())
		);
		if (!grant(notified.map((row) => row.id))) return readable;
	}
	/**
	 * Of the files left, those a row of any `(model, field)` pair holds in that file field that a query the caller
	 * holds reads: each pair's holders of them all in one statement (one scan of its table), then every candidate read in
	 * one batch. ponytail: ≤ 20 holders per file and pair.
	 */
	const held = Effect.fn('Decisions.held')(function* (
		pairs: readonly (readonly [string, string])[]
	) {
		const granted = pairs.filter(([model]) => o.authority.models[model] !== undefined);
		if (granted.length === 0) return [];
		const single = left.size === 1 ? [...left][0] : undefined;
		const files = single === undefined ? unjudged() : [];
		const found = yield* o.db.read(
			granted.map(([model, field]) =>
				single !== undefined
					? holdersOfSql(model, field, single)
					: holdersOfEachSql(model, field, files)
			)
		);
		const cat = catalog_of(o.manifest);
		const reads = yield* Effect.forEach(granted.entries(), ([index, [model, field]]) => {
			const holders = [
				...new Set(
					(found[index]?.rows ?? []).flatMap((row) =>
						typeof row['id'] === 'string' ? [row['id']] : []
					)
				)
			];
			const queries = queriesOf(o.manifest, model).filter(
				(query) =>
					mergeAccessVerdicts([
						o.authority.admin || grantedArms(o.authority, model, query) !== undefined
							? 'allow'
							: 'deny',
						exposed(o.manifest, model, model, model, query).includes(field) ? 'allow' : 'deny'
					]) === 'allow'
			);
			return Effect.forEach(
				queries.flatMap((query) => holders.map((holder) => [query, holder] as const)),
				([query, holder]) =>
					Effect.map(ir.get(cat, model, holder, { select: { [field]: true } }), (read) => ({
						field,
						read: read.kind === 'get' ? { ...read, query } : read
					}))
			);
		});
		const candidates = reads.flat();
		if (candidates.length === 0) return [];
		const got = yield* o.read(
			candidates.map(({ read }) => read),
			{ as: 'caller', authority: o.authority },
			o.bindings
		);
		const shownIds = new Set<string>();
		for (let index = 0; index < got.length; index++) {
			const row = got[index];
			const field = candidates[index]?.field;
			if (field === undefined || !Predicate.isObject(row)) continue;
			for (const id of fileIds(row[field])) shownIds.add(id);
		}
		return [...left].filter((id) => shownIds.has(id));
	});
	const [ownerModel, ownerField] = owner.split('.');
	const automation = o.manifest.automations[owner];
	const route = planFileReadRoute({
		owner,
		actorKind: o.authority.actor.kind,
		isAdmin: o.authority.admin,
		isAutomationOwner: automation !== undefined,
		model: ownerModel,
		field: ownerField,
		isModelFileField:
			ownerModel !== undefined &&
			ownerField !== undefined &&
			o.manifest.models[ownerModel]?.fields[ownerField]?.kind === 'file'
	});
	if (route.kind === 'conversation') {
		const a = o.authority.actor;
		if (route.channel === 'inputs') {
			if (!grant(yield* held([['sys_conversation', 'inputs']]))) return readable;
			if (o.authority.models['sys_message'] !== undefined) {
				const msgRows = yield* o.db.rows(
					Schema.Struct({ file: Schema.String, message: Schema.String }),
					broughtBySql(unjudged())
				);
				if (msgRows.length > 0) {
					const cat = catalog_of(o.manifest);
					const queries = queriesOf(o.manifest, 'sys_message').filter(
						(query) =>
							o.authority.admin || grantedArms(o.authority, 'sys_message', query) !== undefined
					);
					const messages = [...new Set(msgRows.map((row) => row.message))];
					const reads = yield* Effect.forEach(
						queries.flatMap((query) => messages.map((msgId) => [query, msgId] as const)),
						([query, msgId]) =>
							Effect.map(ir.get(cat, 'sys_message', msgId, { select: { id: true } }), (read) =>
								read.kind === 'get' ? { ...read, query } : read
							)
					);
					if (reads.length > 0) {
						const got = yield* o.read(reads, { as: 'caller', authority: o.authority }, o.bindings);
						const seen = new Set(
							got.flatMap((row) =>
								Predicate.isObject(row) && typeof row['id'] === 'string' ? [row['id']] : []
							)
						);
						if (!grant(msgRows.flatMap((row) => (seen.has(row.message) ? [row.file] : []))))
							return readable;
					}
				}
			}
		}
		// ponytail: every file field is scanned for a holder; a file-field index if this read gets hot
		const filed = () =>
			held(
				Object.entries(o.manifest.models).flatMap(([c, spec]) =>
					Object.entries(spec.fields).flatMap(([f, def]) =>
						def.kind === 'file' ? [[c, f] as const] : []
					)
				)
			);
		if (a.kind !== 'member') {
			grant(yield* filed());
			return readable;
		}
		// admins read in-app files, an envoy thread's only through the rule above; an ingest's files are grouped under its
		// output entry (`{ files: [{ id }] }`)
		const shared = yield* o.db.rows(
			Schema.Struct({ id: Schema.String }),
			sharedSql(unjudged(), a.id, !a.external, o.authority.admin, owner)
		);
		if (grant(shared.map((row) => row.id))) grant(yield* filed());
		return readable;
	}
	if (route.kind === 'admin_allow_all') {
		grant([...left]);
		return readable;
	}
	if (route.kind === 'automation_runs' && automation !== undefined) {
		let after: string | null = null;
		for (;;) {
			const runs: readonly (typeof RunOutputRow.Type)[] = yield* o.db.rows(
				RunOutputRow,
				runsHoldingSql(owner, unjudged(), after, RUN_PAGE)
			);
			for (const run of runs)
				if (
					readsRunResult(o.authority, run) &&
					!grant(
						outputFiles(
							automation.output,
							run.output,
							o.manifest.custom_fields,
							o.manifest.models
						).map((file) => file.id)
					)
				)
					return readable;
			const last = runs.at(-1);
			if (runs.length < RUN_PAGE || last === undefined) return readable;
			after = last.id;
		}
	}
	// An import upload or export file belongs to the member who ran its file sync or conversion.
	if (route.kind === 'member_transfer') {
		if (o.authority.actor.kind !== 'member') return readable;
		const mine = yield* o.db.rows(
			Schema.Struct({ id: Schema.String }),
			ownFilesSql(unjudged(), owner, o.authority.actor.id)
		);
		grant(mine.map((row) => row.id));
		return readable;
	}
	if (route.kind !== 'model_file_field') return readable;
	grant(yield* held([[route.model, route.field]]));
	return readable;
});
/** Whether `authority` may read stored file `id` of `owner` (`readableFiles` for one). */
export const readableFile = (o: FileReader, id: string, owner: string) =>
	Effect.map(readableFiles(o, [id], owner), (readable) => readable.has(id));

/**
 * The first of `files` that `authority` may not write into its `owner` (`<model>.<field>`, or an automation's input), or
 * `undefined` when it may write them all: each its own upload for that owner that no row holds yet, or a file it already
 * reads. A bound upload is judged as any other file, so a ref whose holding row the writer no longer reads is not re-bound
 * elsewhere. A visitor's or API key's upload has no `created_by`: theirs is any unbound one for the owner, named by its
 * unguessable upload id. One lookup of every file, one holder check per `(model, field)` owner, and one read check per
 * stored owner.
 */
export const unwritableFile = <F extends { readonly id: string; readonly owner: string }>(
	o: FileReader,
	files: readonly F[]
) =>
	Effect.gen(function* () {
		if (files.length === 0) return undefined;
		const actor = o.authority.actor;
		const by =
			actor.kind === 'member'
				? actor.id
				: actor.kind === 'visitor' || actor.kind === 'api_key'
					? null
					: undefined;
		const stored = new Map(
			(yield* o.db.rows(
				Schema.Struct({ id: Schema.String, field: Schema.String, mine: Schema.Boolean }),
				storedFilesSql(
					JSON.stringify([...new Set(files.map((file) => file.id))]),
					by ?? null,
					by !== undefined
				)
			)).map((row) => [row.id, row])
		);
		// its own upload for this owner is the writer's while no row holds it yet
		const uploaded = (file: F) =>
			admitFileWrite({
				storedField: stored.get(file.id)?.field ?? '',
				targetOwner: file.owner,
				isMine: stored.get(file.id)?.mine === true,
				isBound: false,
				isReadable: false
			}) === 'own_fresh';
		const fresh = Map.groupBy(files.filter(uploaded), (file) => file.owner);
		const filed = [...fresh.keys()].flatMap((owner) => {
			const [model, field] = owner.split('.');
			return model !== undefined &&
				field !== undefined &&
				o.manifest.models[model]?.fields[field]?.kind === 'file'
				? [{ owner, model, field }]
				: [];
		});
		const holding =
			filed.length === 0
				? []
				: yield* o.db.read(
						filed.map(({ owner, model, field }) =>
							boundFilesSql(
								model,
								field,
								JSON.stringify((fresh.get(owner) ?? []).map((file) => file.id))
							)
						)
					);
		const bound = new Set(
			filed.flatMap(({ owner }, index) =>
				(holding[index]?.rows ?? []).map((row) => `${owner}\u0000${String(row['id'])}`)
			)
		);
		const own = (file: F) =>
			admitFileWrite({
				storedField: stored.get(file.id)?.field ?? '',
				targetOwner: file.owner,
				isMine: stored.get(file.id)?.mine === true,
				isBound: bound.has(`${file.owner}\u0000${file.id}`),
				isReadable: false
			}) === 'own_fresh';
		// any other file it must already read, where it is stored
		const readable = new Set<string>();
		for (const [field, group] of Map.groupBy(
			files.filter((file) => !own(file) && (stored.get(file.id)?.field ?? '') !== ''),
			(file) => stored.get(file.id)?.field ?? ''
		))
			for (const id of yield* readableFiles(
				o,
				group.map((file) => file.id),
				field
			))
				readable.add(id);
		return files.find(
			(file) =>
				admitFileWrite({
					storedField: stored.get(file.id)?.field ?? '',
					targetOwner: file.owner,
					isMine: stored.get(file.id)?.mine === true,
					isBound: bound.has(`${file.owner}\u0000${file.id}`),
					isReadable: readable.has(file.id)
				}) === 'deny'
		);
	}).pipe(Effect.withSpan('Decisions.unwritableFile'));
