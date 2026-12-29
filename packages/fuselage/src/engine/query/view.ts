// Logical queries compile into three retained-view forms; row, counter and metadata changes share one lane.
import { Effect, Option, Predicate, Schema } from 'effect';

import { equal_json } from '@norbital-ai/store/kind';
import {
	argument_list,
	catalog_for,
	decode_cursor_payload,
	exposure_of,
	default_fields,
	I18N_COLUMN,
	type Catalog,
	type Pred,
	type SelectIR,
	type SyncStatus
} from '@norbital-ai/store';
import type { ReadIR } from '../../protocol/reads.ts';
import { FuselageError, from_store } from '../../protocol/errors.ts';
import type { Json } from '../../decl/values.ts';
import {
	LIMITS,
	type Authority,
	type Bindings,
	type Captured,
	type RowData
} from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import { canRead, evaluate, type EvalEnv } from './eval.ts';
import { readPredicates } from '../access/authority.ts';
import { readTargets, sortTargets } from './engine.ts';
import {
	compareKeysetTuple,
	compareOrderedKey,
	isStrictlyAfterCursor,
	type KeyTupleComparison
} from './cursor.kernel.ts';
import { jsonbOrder } from '../db/wire.ts';
import { instantOrder, storedField, storedOrder } from '../db/stored.ts';
import { syncs_of } from '../sync/index.ts';
import { approvable } from '../approvals/lock.ts';
import {
	conversationRow,
	ConversationListRow,
	CONVERSATIONS,
	listed
} from '../agent/conversation-list.ts';
import { isStaff, Message } from '../agent/schema.ts';
import { transcriptRow } from '../agent/transcript-row.ts';
import { INBOX_LIMIT, noticeProjector, StoredNotice } from '../notifications/rows.ts';
import { RunImageRow, listedImage, runsCursor } from '../runs/rows.ts';

export type ViewRow = { readonly [field: string]: Json };
export const same = (a: Json | undefined, b: Json | undefined): boolean =>
	a === undefined || b === undefined ? a === b : equal_json(a, b);
const rowOf = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));
const rowsOf = Schema.decodeUnknownOption(
	Schema.Struct({ rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)) })
);
const first = (value: Json): ViewRow | null | undefined => {
	const page = rowsOf(value);
	if (Option.isNone(page) || page.value.rows.length > 1) return undefined;
	const row = page.value.rows[0];
	return row === undefined ? null : typeof row['id'] === 'string' ? row : undefined;
};
const approvalRows = (capture: Captured, model: string): readonly string[] | 'all' => {
	const ids = new Set<string>();
	for (const image of [capture.old, capture.new]) {
		if (image === null || (image['state'] !== 'Pending' && image['state'] !== 'ChangesRequested'))
			continue;
		const records = image['records'];
		if (!Array.isArray(records)) return 'all';
		for (const record of records) {
			if (
				!Predicate.isObject(record) ||
				typeof record['collection'] !== 'string' ||
				typeof record['id'] !== 'string'
			)
				return 'all';
			if (record['collection'] === model) ids.add(record['id']);
		}
	}
	return [...ids];
};
export type RowFetch = {
	readonly read: ReadIR;
	readonly row: (answer: Json) => ViewRow | null | undefined;
};
/** Several rows of a view read in one statement (`id` among them): each one read, by id; `undefined` for an answer it cannot read. */
export type RowsFetch = {
	readonly read: ReadIR;
	readonly rows: (answer: Json) => ReadonlyMap<string, ViewRow> | undefined;
};
/** A record's state with each write sync of its model (`$sync`), as its deliveries give it: absent before its first change. */
export type SyncState = { readonly [sync: string]: SyncStatus };
/** One `$sync` test of a filter's root: the record's state with `sync` is one of `status`. */
export type SyncTest = { readonly sync: string; readonly status: readonly SyncStatus[] };
/** Whether a record's state passes a `$sync` test: a state it names, none before a change. */
export const passes = ({ sync, status }: SyncTest, state: SyncState): boolean => {
	const given = state[sync];
	return given !== undefined && status.includes(given);
};
type Counter = {
	readonly key: string;
	readonly includes: (row: RowData, bindings: Bindings, sync?: SyncState) => boolean | undefined;
};
export type Metadata = {
	readonly model: string;
	readonly id: string;
	readonly keys: readonly string[];
	readonly project: (row: RowData) => ViewRow;
};
type Common = {
	readonly source: ReadIR;
	readonly key: string;
	readonly models: ReadonlySet<string>;
};
type Rows = {
	readonly model: string;
	/** Whether a stored image matches the read's filter and scope; one testing `$sync` is judged given the record's `sync`. */
	readonly matches: (row: RowData, bindings: Bindings, sync?: SyncState) => boolean | undefined;
	/** The `$sync` tests of its filter: a delivery that changes none of them moves no row; one that does is judged. */
	readonly syncs: readonly SyncTest[];
	/**
	 * A stored image as the view's row. Given the row the page holds (`retained`) and the columns the commit changed
	 * (`changed`), a row with layers, a label, `$sync` or `$approval` keeps them from it while the commit changes no
	 * column they are read by.
	 */
	readonly project: (
		row: RowData,
		bindings: Bindings,
		retained?: ViewRow,
		changed?: ReadonlySet<string>
	) => ViewRow | null | undefined;
	readonly fetch?: (id: string) => RowFetch;
	/** The rows of several ids in one read: `id` among them, the view's own filter, order and select. */
	readonly fetchAll?: (ids: readonly string[]) => RowsFetch;
	readonly invalidates?: (capture: Captured) => boolean;
	readonly related?: (capture: Captured, value: Json) => readonly string[] | 'all';
};
export type GetView = Common & Rows & { readonly kind: 'get'; readonly id: string };
/** How many rows a read matches (an aggregate counting alone): kept from each change's images, as a page's `total` is. */
export type CountView = Common &
	Pick<Rows, 'model' | 'matches' | 'syncs' | 'invalidates'> & {
		readonly kind: 'count';
		readonly counters: readonly Counter[];
	};
export type ReadView = Common &
	Rows & {
		readonly kind: 'read';
		readonly limit: number;
		readonly bounded: boolean;
		readonly place: (rows: readonly ViewRow[], row: ViewRow) => number | undefined;
		readonly kept: (before: ViewRow, after: ViewRow, capture: Captured) => boolean;
		readonly counters: readonly Counter[];
		readonly metadata: readonly Metadata[];
		readonly arrivals?: (row: RowData) => ViewRow | undefined;
		/** A cursor page holds only the rows after its cursor: whether a stored image sorts after it (`undefined`: re-read). */
		readonly after?: (image: RowData) => boolean | undefined;
		/** A bounded page's `next` where rows follow its last one. */
		readonly cursor?: (last: ViewRow) => string | undefined;
	};
type OpaqueView = Common & { readonly kind: 'opaque' };
type HistoryView = Common & {
	readonly kind: 'history';
	readonly target: { readonly model: string; readonly id: string };
};
type RequestView = Common & {
	readonly kind: 'request';
	/** Composed requests retain and update each named root; a named read (`one`) answers as its only root does. */
	readonly roots: readonly { readonly key: string; readonly plan: ViewPlan }[];
	readonly one?: true | undefined;
};
export type ViewPlan = GetView | ReadView | CountView | OpaqueView | HistoryView | RequestView;
export function sourceKeys(read: ReadIR): readonly string[] {
	return [
		JSON.stringify(read),
		...(read.kind === 'request'
			? read.roots.flatMap((root) =>
					('read' in root ? [root.read] : root.as_of).flatMap(sourceKeys)
				)
			: [])
	];
}

const utf8 = new TextEncoder();
const textOrder = (left: string, right: string): number => {
	const a = utf8.encode(left),
		b = utf8.encode(right);
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const delta = (a[i] ?? 0) - (b[i] ?? 0);
		if (delta !== 0) return delta;
	}
	return a.length - b.length;
};
const newest =
	(field: string): ReadView['place'] =>
	(rows, row) => {
		const at = instantOrder(row[field]),
			id = row['id'];
		if (at === undefined || typeof id !== 'string') return undefined;
		for (const [index, other] of rows.entries()) {
			const time = instantOrder(other[field]),
				otherId = other['id'];
			if (time === undefined || typeof otherId !== 'string') return undefined;
			if (time < at || (time === at && textOrder(otherId, id) < 0)) return index;
		}
		return rows.length;
	};
function decidable(cat: Catalog, model: string, p: Pred): boolean {
	switch (p.t) {
		case 'and':
		case 'or':
			return p.of.every((part) => decidable(cat, model, part));
		case 'not':
			return decidable(cat, model, p.of);
		case 'one':
		case 'many':
		case 'count':
		case 'agg':
		case 'geo':
		case 'period':
		case 'bound':
		case 'path':
		case 'each':
		case 'arm':
		case 'search':
		case 'similar':
		case 'sync':
			return false;
		case 'const':
			return true;
		case 'cmp':
			if (
				p.op !== 'eq' &&
				p.op !== 'ne' &&
				cat.models.get(model)?.fields.get(p.field)?.pg === 'text'
			)
				return false;
			return !p.field.includes('.') && !(p.arg._tag === 'Field' && p.arg.field.includes('.'));
		case 'in':
			return !p.field.includes('.') && (argument_list(p.args) || p.args._tag !== 'Member');
		default:
			return !p.field.includes('.');
	}
}

/** Whether `p` reads `model`'s own table again (a relation back to it, a similarity): another row of it can decide a row. */
export const rereads = (p: Pred, model: string): boolean => {
	switch (p.t) {
		case 'and':
		case 'or':
			return p.of.some((x) => rereads(x, model));
		case 'not':
			return rereads(p.of, model);
		case 'one':
		case 'many':
			return p.target === model || rereads(p.pred, model);
		case 'count':
		case 'agg':
			return p.target === model;
		case 'each':
		case 'arm':
			return rereads(p.pred, model);
		case 'similar':
			return true;
		default:
			return false;
	}
};

/** The `$sync` tests of a read's root predicate on its rows: only a root's `and`, `or` and `not` hold them (never a policy's). */
const syncsIn = (p: Pred): readonly SyncTest[] =>
	p.t === 'sync'
		? [{ sync: p.sync, status: p.status }]
		: p.t === 'and' || p.t === 'or'
			? p.of.flatMap(syncsIn)
			: p.t === 'not'
				? syncsIn(p.of)
				: [];
/** `p` with each `$sync` test of its root decided by the record's state: a state the test names, none before a change. */
export const withSync = (p: Pred, sync: SyncState): Pred => {
	if (p.t === 'sync') return { t: 'const', value: passes(p, sync) };
	if (p.t === 'and' || p.t === 'or')
		return { t: p.t, of: p.of.map((part) => withSync(part, sync)) };
	if (p.t === 'not') return { t: 'not', of: withSync(p.of, sync) };
	return p;
};

export class ViewCompiler {
	private readonly cat: Catalog;
	private readonly manifest: EngineManifest;
	constructor(cat: Catalog, manifest: EngineManifest) {
		this.cat = cat;
		this.manifest = manifest;
	}
	/**
	 * Whether a stored image matches a read's filter and the reader's scope, where JavaScript can tell. A filter testing
	 * `$sync` (`syncs`) is told given the record's state, each state's predicate decided once.
	 */
	private filter(
		model: string,
		query: string | undefined,
		where: Pred | undefined,
		authority: Authority
	) {
		const cat = this.cat;
		const predicates = readPredicates(authority, model, query ?? 'default');
		const syncs = where === undefined ? [] : syncsIn(where);
		const decide = (where: Pred | undefined) => {
			const unknown =
				(where !== undefined && !decidable(cat, model, where)) ||
				predicates?.some((p) => !decidable(cat, model, p));
			return (row: RowData, bindings: Bindings): boolean | undefined => {
				if (unknown) return undefined;
				const env: EvalEnv = { cat, bindings, authority };
				return (
					canRead(env, model, row, query ?? 'default') &&
					(where === undefined || evaluate(env, model, where, row))
				);
			};
		};
		const plain = decide(where),
			given = new Map<string, ReturnType<typeof decide>>();
		const matches: Rows['matches'] = (row, bindings, sync) => {
			if (syncs.length === 0 || where === undefined) return plain(row, bindings);
			if (sync === undefined) return undefined;
			const state = syncs.map((test) => Number(passes(test, sync))).join('');
			let judge = given.get(state);
			if (judge === undefined) given.set(state, (judge = decide(withSync(where, sync))));
			return judge(row, bindings);
		};
		// a filter or scope that reads the model again (a parent's state) holds a row by another row: any commit to it re-reads
		const back = [...(where === undefined ? [] : [where]), ...(predicates ?? [])].some((p) =>
			rereads(p, model)
		);
		return { matches, syncs, back };
	}
	compile(read: ReadIR, authority: Authority): Effect.Effect<ViewPlan, FuselageError> {
		return Effect.gen(
			function* (this: ViewCompiler): Effect.fn.Return<ViewPlan, FuselageError> {
				const common = {
					source: read,
					key: JSON.stringify(read),
					models: readTargets(this.cat, read, authority)
				};
				const opaque = (): OpaqueView => ({ ...common, kind: 'opaque' });
				const page = (rows: Omit<Rows, 'syncs'>, limit: number, field: string): ReadView => ({
					...common,
					...rows,
					syncs: [],
					kind: 'read',
					limit,
					bounded: true,
					counters: [],
					metadata: [],
					place: newest(field),
					kept: (before, after) => same(before[field], after[field])
				});
				switch (read.kind) {
					case 'request': {
						const roots: { key: string; plan: ViewPlan }[] = [];
						for (const root of read.roots) {
							const approved = 'read' in root && root.approved === true;
							roots.push({
								key: root.root,
								// ponytail: an approved page is read again on every change of its models or of a request on them; patch it
								// row by row when one is costly
								plan:
									'read' in root && !approved
										? yield* this.compile(root.read, authority)
										: {
												kind: 'opaque',
												source: { kind: 'request', roots: [root] },
												key: JSON.stringify(root),
												models: new Set([
													...('read' in root ? [root.read] : root.as_of).flatMap((ir) => [
														...readTargets(this.cat, ir, authority)
													]),
													...(approved ? ['fus_approvals'] : [])
												])
											}
							});
						}
						return {
							...common,
							kind: 'request',
							roots,
							one: read.one,
							models: new Set(roots.flatMap((root) => [...root.plan.models]))
						};
					}
					case 'history':
						return { ...common, kind: 'history', target: { model: read.model, id: read.id } };
					case 'aggregate': {
						// a count alone is kept from each change, as a page's `total`; a measure or a bucket is read again
						const measured = [read.sum, read.avg, read.min, read.max].some(
							(fields) => (fields?.length ?? 0) > 0
						);
						if (read.count !== true || read.by.length > 0 || measured || read.page !== undefined)
							return opaque();
						const { matches, syncs, back } = this.filter(
							read.model,
							read.query,
							read.where,
							authority
						);
						return {
							...common,
							kind: 'count',
							model: read.model,
							matches,
							syncs,
							counters: [{ key: 'count', includes: matches }],
							...(back ? { invalidates: (capture: Captured) => capture.model === read.model } : {})
						};
					}
					case 'similar':
					case 'approvals':
						return opaque();
					case 'transcript':
						return {
							...page(
								{
									model: read.model,
									matches: (row) =>
										row['conversation'] === read.conversation &&
										(read.from === undefined || Number(row['seq']) >= read.from),
									project: (row) => {
										const value = Schema.decodeUnknownOption(Message)(row);
										return Option.isNone(value)
											? undefined
											: transcriptRow(value.value, isStaff(authority), read.access === 'thread');
									}
								},
								LIMITS.page.all,
								'seq'
							),
							bounded: false,
							place: (rows, row) => {
								const seq = row['seq'];
								if (typeof seq !== 'number') return undefined;
								const at = rows.findIndex(
									(other) => typeof other['seq'] === 'number' && other['seq'] > seq
								);
								return at < 0 ? rows.length : at;
							},
							metadata: [
								{
									model: 'sys_conversation',
									id: read.conversation,
									keys: ['status', 'inputs', 'outputs'],
									project: (row) => {
										const value: { [key: string]: Json } = {},
											status = row['status'];
										if (status === 'idle' || status === 'running' || status === 'stopped')
											value['status'] = status;
										for (const key of ['inputs', 'outputs']) {
											const refs = row[key];
											if (Array.isArray(refs) && refs.length > 0) value[key] = refs;
										}
										return value;
									}
								}
							]
						};
					case 'inbox': {
						const noticeRow = noticeProjector(this.manifest.messages);
						const project = (row: RowData) =>
							Option.map(Schema.decodeUnknownOption(StoredNotice)(row), noticeRow);
						return {
							...page(
								{
									model: read.model,
									matches: (row) => row['member'] === read.member,
									project: (row) => Option.getOrUndefined(project(row))
								},
								INBOX_LIMIT,
								'at'
							),
							counters: [
								{
									key: 'unread',
									includes: (row) => row['member'] === read.member && row['read_at'] == null
								}
							],
							arrivals: (row) =>
								row['member'] === read.member ? Option.getOrUndefined(project(row)) : undefined
						};
					}
					case 'conversations':
						return {
							...page(
								{
									model: read.model,
									matches: (row) =>
										(read.id !== undefined && row['id'] !== read.id) ||
										(read.envoy !== undefined && row['envoy'] !== read.envoy) ||
										(!(
											(read.workspace || read.envoy !== undefined) &&
											read.archived === undefined
										) &&
											(row['archived_at'] != null) !== (read.archived === true))
											? false
											: listed(row, read.member, authority.admin, read.workspace, read.envoy)
												? true
												: read.envoy === undefined &&
													  (row['parent'] ?? null) === null &&
													  (row['integration'] ?? null) !== null
													? undefined
													: false,
									project: (row) => {
										if (
											row['integration'] != null &&
											row['kind'] === 'dm' &&
											row['peer'] === undefined
										)
											return undefined;
										if (read.workspace && row['owner'] != null && row['peer'] === undefined)
											return undefined;
										if (row['kind'] === 'task' && row['task_run'] === undefined) return undefined;
										if (row['indicator'] === undefined) return undefined;
										return Option.getOrUndefined(
											Option.map(
												Schema.decodeUnknownOption(ConversationListRow)(row),
												conversationRow
											)
										);
									},
									fetch: (id) => ({ read: { ...read, id }, row: first })
								},
								CONVERSATIONS,
								'at'
							),
							related: (capture) => {
								if (capture.model !== 'sys_message') return 'all';
								return [
									...new Set(
										[capture.old?.['conversation'], capture.new?.['conversation']].filter(
											(id): id is string => typeof id === 'string'
										)
									)
								];
							}
						};
					case 'runs':
						return read.after !== undefined || read.match?.due_at !== undefined
							? opaque()
							: {
									...page(
										{
											model: read.model,
											matches: (row) => {
												const { match } = read,
													listed =
														authority.actor.kind === 'member' &&
														(read.id === undefined || row['id'] === read.id) &&
														(read.automation === undefined ||
															row['automation'] === read.automation) &&
														(match?.id === undefined || row['id'] === match.id.eq) &&
														(match?.status === undefined || row['state'] === match.status.eq) &&
														(match?.cause === undefined || row['cause'] === match.cause.eq);
												// an image holds no input (`runPiece`): a run an input condition may match is read again (`fetch`)
												return listed && match?.input !== undefined ? undefined : listed;
											},
											project: (image) => {
												const row = Schema.decodeUnknownOption(RunImageRow)(image);
												if (Option.isNone(row)) return undefined;
												const shown = listedImage(authority, row.value, read.brief === true);
												return shown == null ? shown : Option.getOrUndefined(rowOf(shown));
											},
											fetch: (id) => ({ read: { ...read, id, limit: 1 }, row: first })
										},
										Math.min(Math.max(1, read.limit), 500),
										'due_at'
									),
									cursor: runsCursor,
									related: (capture, value) => {
										if (capture.model !== 'sys_user') return 'all';
										const page = rowsOf(value);
										if (Option.isNone(page)) return 'all';
										return page.value.rows.flatMap((row) =>
											Predicate.isObject(row['trigger']) &&
											row['trigger']['ref'] === `member:${capture.id}` &&
											typeof row['id'] === 'string'
												? [row['id']]
												: []
										);
									}
								};
					case 'get':
					case 'read': {
						// a first row per group, or rows in search-rank order, is placed only by the store: every change re-reads
						if (
							read.kind === 'read' &&
							((read.first_per?.length ?? 0) > 0 ||
								(read.search !== undefined &&
									((read.order?.length ?? 0) === 0 || /^\/semantic(\s|$)/.test(read.search))))
						)
							return opaque();
						const { cat } = this,
							model = read.model,
							query = read.query;
						const where = read.kind === 'get' ? undefined : read.where;
						const filter = this.filter(model, query, where, authority),
							{ syncs, back } = filter;
						// a text search holds a row to its words too, which only the store tests: a row its filter keeps is not told
						const searched = read.kind === 'read' && read.search !== undefined;
						const matches: Rows['matches'] = (raw, bindings, sync) => {
							if (read.kind === 'get' && raw['id'] !== read.id) return false;
							const kept = filter.matches(raw, bindings, sync);
							return kept && searched ? undefined : kept;
						};
						const projected = yield* catalog_for(cat, model, query).pipe(
							Effect.flatMap((view) => exposure_of(view, model)),
							Effect.mapError(from_store)
						);
						// the reader's own default (`items` in store/read/sql): a record or a `{}` (whole) read keeps heavy fields
						const fields =
							read.select.fields ??
							default_fields(projected, read.kind === 'get' || read.select.whole === true);
						const writes = [...syncs_of(this.manifest).values()].filter(
							(sync) => sync.model === model && sync.write
						);
						const isApprovable = approvable(this.manifest, cat).has(model);
						const hasUserField =
							common.models.has('sys_user') ||
							isApprovable ||
							Object.keys(read.select.relations).length > 0 ||
							fields.some((name) => {
								const field = projected.model.fields.get(name);
								return (
									projected.model.one.get(name)?.targets.includes('sys_user') === true ||
									field?.arms?.includes('sys_user') === true ||
									name === 'created_by' ||
									name === 'updated_by'
								);
							});
						const models = new Set([
							...common.models,
							'fus_approvals',
							...(hasUserField ? ['sys_user'] : []),
							...(writes.length > 0 ? ['sys_outbox'] : [])
						]);
						const dependencies: Rows['related'] = (capture, value) => {
							// a request or a delivery changes what a row shows (`$approval`, `$sync`), never whether the read holds it (a
							// delivery a filter tests is judged, `syncs`)
							const held = (ids: readonly string[] | 'all'): readonly string[] | 'all' => {
								if (ids === 'all' || !Predicate.isObject(value)) return ids;
								const rows = value['rows'],
									shown = new Set(
										Array.isArray(rows)
											? rows.map((row) => (Predicate.isObject(row) ? row['id'] : null))
											: [value['id']]
									);
								return ids.filter((id) => shown.has(id));
							};
							if (capture.model === 'fus_approvals') return held(approvalRows(capture, model));
							if (capture.model === 'sys_outbox') {
								const ids = new Set<string>();
								for (const image of [capture.old, capture.new]) {
									if (image === null || image['model'] !== model) continue;
									const id = image['record'];
									if (typeof id !== 'string') return 'all';
									ids.add(id);
								}
								return held([...ids]);
							}
							if (
								capture.model === 'sys_user' &&
								!common.models.has('sys_user') &&
								same(capture.old?.['name'], capture.new?.['name']) &&
								same(capture.old?.['email'], capture.new?.['email'])
							)
								return [];
							return 'all';
						};
						const related =
							Object.keys(read.select.relations).length > 0 ||
							cat.models.get(model)?.label_link !== undefined ||
							projected.model.record_label?.stored === false ||
							writes.length > 0 ||
							approvable(this.manifest, cat).has(model);
						// what a row's layers and label are read by beside its key: its one-relations' columns, the columns its label reads
						const reads = new Set<string>();
						for (const rel of Object.keys(read.select.relations)) {
							const field = projected.model.one.has(rel)
								? projected.model.fields.get(rel)
								: undefined;
							if (field === undefined) continue;
							if (field.arms === undefined) reads.add(field.column);
							else for (const arm of field.arms) reads.add(`${field.column}__${arm}`);
						}
						const label = projected.model.record_label;
						if (label?.stored === false)
							for (const path of label.paths) {
								const head = path.split('.')[0] ?? path;
								reads.add(projected.model.fields.get(head)?.column ?? head);
							}
						const link = cat.models.get(model)?.label_link;
						if (link !== undefined) reads.add(link.model).add(link.record);
						const beside = [...Object.keys(read.select.relations), '$label', '$sync', '$approval'];
						const spoken = projected.model.translated.filter((name) => fields.includes(name));
						const project: Rows['project'] = (raw, _bindings, retained, changed) => {
							if (read.kind === 'read' && read.search !== undefined) return undefined;
							const carried = related || retained?.['$approval'] !== undefined;
							// the row's layers, label, `$sync` and `$approval` as the page holds them: the commit changed none they are read by
							if (
								carried &&
								(retained === undefined ||
									changed === undefined ||
									[...reads].some((column) => changed.has(column)))
							)
								return undefined;
							const row = raw,
								id = row['id'];
							if (typeof id !== 'string') return undefined;
							const out: { [key: string]: Json } = { id };
							for (const name of fields) {
								if (name === 'id') continue;
								const field = projected.model.fields.get(name);
								if (field === undefined || name.includes('.')) return undefined;
								// a numeric JSON number has lost its scale (`storedCaptures`): the row is fetched
								if (field.pg === 'numeric' && typeof row[field.column] === 'number')
									return undefined;
								const value = storedField(field, row);
								if (value === undefined) return undefined;
								out[name] = value;
							}
							if (spoken.length > 0) {
								const kept = row[I18N_COLUMN];
								if (kept === undefined) return undefined;
								out['$i18n'] = !Predicate.isObject(kept)
									? {}
									: jsonbOrder(
											Object.fromEntries(
												spoken.flatMap((name) =>
													kept[name] === undefined ? [] : [[name, kept[name]]]
												)
											)
										);
							}
							if (carried && retained !== undefined)
								for (const key of beside) {
									const value = retained[key];
									if (value !== undefined) out[key] = value;
								}
							return jsonbOrder(out);
						};
						if (read.kind === 'get')
							return {
								...common,
								models,
								kind: 'get',
								model,
								id: read.id,
								matches,
								syncs,
								project,
								related: dependencies,
								...(back ? { invalidates: (capture: Captured) => capture.model === model } : {})
							};
						const { total, ...source } = read;
						const order = [...(read.order ?? []), { field: 'id', dir: 'asc' as const }];
						const orderDirs = order.map((k) => k.dir);
						const place: ReadView['place'] = (rows, row) => {
							for (const [index, other] of rows.entries()) {
								const comps: KeyTupleComparison[] = [];
								for (const key of order) {
									if ('near' in key && key.near !== undefined) return undefined;
									const field = projected.model.fields.get(key.field),
										a = row[key.field],
										b = other[key.field];
									if (field === undefined || a === undefined || b === undefined) return undefined;
									const aNull = a === null;
									const bNull = b === null;
									let cmp: -1 | 0 | 1 = 0;
									if (!aNull && !bNull) {
										if (field.pg === 'text' && a !== b) return undefined;
										const delta = storedOrder(field, a, b);
										if (delta === undefined || (delta === 0 && field.pg === 'timestamptz'))
											return undefined;
										cmp = delta < 0 ? -1 : delta > 0 ? 1 : 0;
									}
									comps.push({ aNull, bNull, cmp });
									if (compareOrderedKey(key.dir, aNull, bNull, cmp) !== 0) break;
								}
								const res = compareKeysetTuple(orderDirs.slice(0, comps.length), comps);
								if (res < 0) return index;
							}
							return rows.length;
						};
						// a cursor holds the store's `seek` keys (the sort keys, then `id`) as text; nulls sort last ascending, first descending
						const cursor =
							read.page._tag === 'Limit' && read.page.after !== undefined
								? decode_cursor_payload(read.page.after)
								: null;
						const after =
							(keys: readonly (string | null)[]) =>
							(image: RowData): boolean | undefined => {
								if (keys.length !== order.length) return undefined;
								const comps: KeyTupleComparison[] = [];
								for (const [index, key] of order.entries()) {
									if ('near' in key && key.near !== undefined) return undefined;
									const field = projected.model.fields.get(key.field),
										bound = keys[index];
									if (field === undefined || field.arms !== undefined || bound === undefined)
										return undefined;
									const value = image[field.column];
									if (value === undefined) return undefined;
									const aNull = value === null;
									const bNull = bound === null;
									let cmp: -1 | 0 | 1 = 0;
									if (!aNull && !bNull) {
										const typed = field.pg === 'bool' ? bound === 'true' : bound;
										if (field.pg === 'text' && value !== typed) return undefined;
										const delta = storedOrder(field, value, typed);
										if (delta === undefined) return undefined;
										cmp = delta < 0 ? -1 : delta > 0 ? 1 : 0;
									}
									comps.push({ aNull, bNull, cmp });
									if (compareOrderedKey(key.dir, aNull, bNull, cmp) !== 0) break;
								}
								return isStrictlyAfterCursor(orderDirs.slice(0, comps.length), comps);
							};
						const select: SelectIR = { fields, relations: read.select.relations };
						return {
							...common,
							models,
							kind: 'read',
							model,
							matches,
							syncs,
							project,
							related: dependencies,
							limit: read.page._tag === 'Limit' ? read.page.limit : LIMITS.page.all,
							...(cursor === null
								? {}
								: { after: cursor === undefined ? () => undefined : after(cursor.k) }),
							bounded: false,
							counters: total ? [{ key: 'total', includes: matches }] : [],
							metadata: [],
							place,
							kept: (_before, _after, capture) =>
								capture.old !== null &&
								capture.new !== null &&
								order.every(({ field }) => {
									const head = field.split('.')[0];
									if (head === undefined) return false;
									const column = projected.model.fields.get(head)?.column ?? head;
									return same(capture.old?.[column], capture.new?.[column]);
								}),
							fetch: (id) => ({
								read: {
									...source,
									select,
									page: { _tag: 'Limit', limit: 1 },
									where: {
										t: 'and',
										of: [
											...(read.where === undefined ? [] : [read.where]),
											{ t: 'cmp', field: 'id', op: 'eq', arg: { _tag: 'Lit', value: id } }
										]
									}
								},
								row: first
							}),
							// one statement for them all: the ids a list (`id = ANY(…)`), read through the relationship's own key
							fetchAll: (ids) => ({
								read: {
									...source,
									select,
									page: { _tag: 'Limit', limit: Math.max(1, ids.length) },
									where: {
										t: 'and',
										of: [
											...(read.where === undefined ? [] : [read.where]),
											{ t: 'in', field: 'id', negated: false, args: [...ids] }
										]
									}
								},
								rows: (answer) => {
									const page = rowsOf(answer);
									if (Option.isNone(page)) return undefined;
									const out = new Map<string, ViewRow>();
									for (const row of page.value.rows) {
										if (typeof row['id'] !== 'string') return undefined;
										out.set(row['id'], row);
									}
									return out;
								}
							}),
							invalidates: (capture) =>
								(back && capture.model === model) ||
								sortTargets(cat, model, read.order).has(capture.model)
						};
					}
				}
			}.bind(this)
		);
	}
}
