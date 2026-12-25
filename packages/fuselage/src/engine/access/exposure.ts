// The caller's authorized model catalogue for generated forms and record views.
import { Effect, Result, Schema } from 'effect';
import type { ActionGrant, ModelExposure, Fields } from '@norbital-ai/ui';
import type { Authority } from '../contracts.ts';
import type { EngineManifest } from '../manifest.ts';
import { relations as manifestRelations } from '../manifest.ts';
import { nullable_of_expr, type LayerColumns } from '../../decl/model.ts';
import { FieldsSchema } from '../../protocol/public-page.ts';
import { SYSTEM } from '../../system/index.ts';
import { grantedArms, historyArms, queriesOf, recordQueries, sync_owned, viewQuery } from './authority.ts';
import { label_paths } from '@norbital-ai/store/label';
import { catalog_of } from './pred.ts';
import { default_fields, HEAVY, query_fields, query_of, SYSTEM_COLUMNS, type ExposureInfo, type ModelInfo } from '@norbital-ai/store';
import type { Fields as KindFields, Kind } from '@norbital-ai/store/kind';
import { customShape } from '../callables/kinds.ts';
import type { ReadCatalog } from '../../protocol/read-answer.ts';
import { FuselageError } from '../../protocol/errors.ts';

/** A catalogue fault: the validated manifest does not hold what its own catalogue names. */
const fault = (message: string) => Effect.fail(FuselageError.make('internal', 'derive', message));
/** What the caller's client decodes reads by; a query they do not hold is not in it. */
export const read_catalog = Effect.fn('fuselage.read_catalog')(function* (m: EngineManifest, a: Authority) {
	const cat = catalog_of(m), models = { ...SYSTEM.models, ...m.models }, relationships = { ...SYSTEM.relationships, ...m.relationships };
	const expand = (kind: Kind, seen: ReadonlySet<string>): Effect.Effect<Kind, FuselageError> => {
		const fields = (members: KindFields): Effect.Effect<KindFields, FuselageError> =>
			Effect.map(
				Effect.forEach(Object.entries(members), ([name, child]) => Effect.map(expand(child, seen), (expanded) => [name, expanded] as const)),
				(entries) => Object.fromEntries(entries)
			);
		switch (kind.kind) {
			case 'custom': {
				const shape = customShape(m.custom_fields, kind.of);
				if (shape === undefined || seen.has(kind.of)) return fault(`Invalid custom read field '${kind.of}'.`);
				const { kind: _kind, of: _of, ...common } = kind;
				return Effect.map(expand(shape, new Set([...seen, kind.of])), (resolved): Kind => ({ kind: 'json', shape: resolved, ...common }));
			}
			case 'object': {
				const object = kind;
				return Effect.map(
					Effect.all([fields(object.fields), object.rest === undefined ? Effect.succeed(undefined) : expand(object.rest, seen)]),
					([members, rest]): Kind => ({ ...object, fields: members, ...(rest === undefined ? {} : { rest }) })
				);
			}
			case 'record': {
				const record = kind;
				return Effect.map(expand(record.of, seen), (of): Kind => ({ ...record, of }));
			}
			case 'json': {
				const json = kind;
				return json.shape === undefined ? Effect.succeed(json) : Effect.map(expand(json.shape, seen), (shape): Kind => ({ ...json, shape }));
			}
			case 'union': {
				const union = kind;
				// Untagged arms are scalars: nothing to expand.
				return 'of' in union
					? Effect.succeed(union)
					: Effect.map(
						Effect.forEach(Object.entries(union.arms), ([tag, members]) => Effect.map(fields(members), (expanded) => [tag, expanded] as const)),
						(arms): Kind => ({ ...union, arms: Object.fromEntries(arms) })
					);
			}
			default: return Effect.succeed(kind);
		}
	};
	/** Every field of a model a read may answer, whatever query shows it. */
	const fields_of = Effect.fnUntraced(function* (info: ModelInfo) {
		const model = models[info.name];
		if (model === undefined) return yield* fault(`Missing read model '${info.name}'.`);
		const relations: (readonly [string, unknown])[] = [];
		for (const [path, relation] of Object.entries(relationships)) {
			if (!path.startsWith(`${info.name}.`) || path.slice(info.name.length + 1).includes('.')) continue;
			const targets = typeof relation.to === 'string' ? [relation.to] : relation.to;
			const first = targets[0];
			if (first === undefined) return yield* fault(`Read relation '${path}' has no target.`);
			relations.push([path.slice(info.name.length + 1), { kind: 'ref', ...relation, to: targets.length === 1 ? first : targets }]);
		}
		const fields = yield* fieldsOf([
			...Object.entries(model.fields),
			...Object.entries(model.computed ?? {}).map(([name, computed]) => [name, {
				kind: computed.kind,
				...(computed.kind === 'decimal' ? { scale: computed.scale ?? 0 } : {}),
				...(nullable_of_expr(computed.expr, model) ? { optional: true } : {})
			}] as const),
			...relations,
			...(!info.fields.has('id') ? [] : [['id', { kind: 'ref', to: info.name }] as const]),
			...(info.audit !== true ? [] : [
				['revision', { kind: 'int' }],
				['created_at', { kind: 'instant' }], ['updated_at', { kind: 'instant' }],
				['created_by', { kind: 'ref', to: 'sys_user', optional: true }], ['updated_by', { kind: 'ref', to: 'sys_user', optional: true }]
			] as const)
		]);
		return fields;
	});
	const queries: { [root: string]: { [name: string]: ReadCatalog['queries'][string][string] } } = {};
	const described = new Map<string, { readonly info: ModelInfo; readonly named: Set<string> }>();
	/** A level as a client decodes it, its model's fields noted for the model's own entry. */
	const level_of = (level: ExposureInfo, many: boolean): ReadCatalog['queries'][string][string][string] => {
		const shown = query_fields(level), held = described.get(level.name) ?? { info: level.model, named: new Set<string>() };
		described.set(level.name, held);
		for (const field of default_fields(level, true)) held.named.add(field);
		return { model: level.name, ...(many ? { many: true as const } : {}), fields: level.fields === 'all' ? 'all' : shown };
	};
	for (const root of cat.exposures.keys()) {
		if (root === 'sys_run') continue;
		for (const name of queriesOf(m, root)) {
			const query = query_of(cat, root, name);
			if (query === undefined || (!a.admin && grantedArms(a, root, name) === undefined)) continue;
			(queries[root] ??= {})[name] = Object.fromEntries([
				[root, level_of(query.root, false)],
				...[...query.layers].map(([path, level]) => {
					const at = path.lastIndexOf('.'), parent = path.slice(0, at) === root ? query.root : query.layers.get(path.slice(0, at));
					return [path, level_of(level, parent?.model.many.has(path.slice(at + 1)) === true)] as const;
				})
			]);
		}
	}
	const known: { [model: string]: ReadCatalog['models'][string] } = {};
	for (const [name, { info, named }] of described) {
		const kinds = yield* fields_of(info), fields: Record<string, Kind> = {};
		for (const field of named) {
			const kind = kinds[field];
			if (kind === undefined) return yield* fault(`Missing read field '${name}.${field}'.`);
			fields[field] = yield* expand(kind, new Set());
		}
		known[name] = {
			fields,
			always: SYSTEM_COLUMNS.filter((column) => info.fields.has(column)),
			heavy: [...named].filter((field) => HEAVY.has(info.fields.get(field)?.kind ?? ''))
		};
	}
	const catalog: ReadCatalog = { models: known, queries };
	return catalog;
});

const labelMetadata = (
	model: {
		record_label?: string;
		search?: { text: readonly string[] };
	},
	readable: (field: string) => boolean
) => {
	const expression = model.record_label;
	const decoded = label_paths(expression);
	if (Result.isFailure(decoded)) return fault(`Invalid record_label: ${decoded.failure}`);
	const paths = decoded.success;
	const fields = [...new Set(paths.map((path) => path.split('.')[0] ?? path))];
	const visible = expression !== undefined && paths.every(readable);
	const search = [...(visible ? ['$label'] : []), ...(model.search?.text.filter(readable) ?? [])];
	return Effect.succeed({
		label: visible ? fields : [],
		...(visible ? { record_label: expression, label_paths: paths } : {}),
		...(search.length === 0 ? {} : { search })
	});
};

/** A relationship's static `where` is JSON by construction; decoded once for the browser's picker. */
const decodePickerWhere = Schema.decodeUnknownEffect(
	Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Json))
);
const pickerWhere = (where: unknown) =>
	decodePickerWhere(where).pipe(
		Effect.mapError((error) => FuselageError.make('internal', 'derive', error.message, error))
	);

type ChildInput = NonNullable<NonNullable<ModelExposure['update']>['with']>[string];
type Relation = NonNullable<ModelExposure['relations']>[string];
/** Required stamps of the initial state are supplied by the engine on create. */
const initialStamps = (m: EngineManifest, model: string): readonly string[] =>
	Object.values(m.models[model]?.fields ?? {}).flatMap((kind) => {
		const stamp = kind.kind === 'state' ? kind.states[kind.initial]?.stamp : undefined;
		return stamp === undefined ? [] : [stamp];
	});
/** The fields a read-only remote sync writes for `model` (everything but its local fields). */
function syncFields(m: EngineManifest, model: string): readonly string[] {
	const owned = sync_owned(m, model);
	if (owned === undefined) return [];
	const local = owned.local;
	const fields = [
		...Object.keys(m.models[model]?.fields ?? {}),
		...Object.keys(m.relationships)
			.filter((key) => key.startsWith(`${model}.`))
			.map((key) => key.slice(model.length + 1))
	];
	return fields.filter((field) => !local.includes(field));
}
/**
 * The columns `path` admits for this caller: the model's declaration there, narrowed to the union of the caller's arms
 * of the verb (an administrator holds every declared column); `undefined` when no held arm names the path.
 */
function admitted(
	a: Authority,
	root: string,
	declared: LayerColumns,
	verb: 'create' | 'update',
	path: string
): readonly string[] | undefined {
	const columns = declared[path];
	if (columns === undefined) return undefined;
	if (a.admin) return columns;
	const arms = (a.models[root]?.[verb] ?? []).filter((arm) => Object.hasOwn(arm.columns, path));
	return arms.length === 0
		? undefined
		: columns.filter((field) => arms.some((arm) => arm.columns[path]?.includes(field)));
}
/** The child layers one level under `path` as the record forms write them, through the root's access point only. */
function childInputs(
	m: EngineManifest,
	a: Authority,
	root: string,
	declared: LayerColumns,
	path: string,
	model: string,
	verb: 'create' | 'update',
	filled?: LayerColumns
): Readonly<Record<string, ChildInput>> {
	const out: Record<string, ChildInput> = {};
	for (const at of Object.keys(declared)) {
		const inverse = at.startsWith(`${path}.`) ? at.slice(path.length + 1) : '';
		if (inverse === '' || inverse.includes('.')) continue;
		const relation = manifestRelations(m).inverse.get(`${model}.${inverse}`);
		const columns = admitted(a, root, declared, verb, at);
		if (relation === undefined || columns === undefined) continue;
		const { spec: relationSpec, from: child, fk } = relation;
		const remote = syncFields(m, child);
		const own = columns.filter((field) => !remote.includes(field) && field !== fk);
		const free = !relationSpec.owned && !remote.includes(fk);
		const supplied = [...new Set([...(filled?.[at] ?? []), ...initialStamps(m, child)])]
			.filter((field) => own.includes(field));
		out[inverse] = {
			model: child,
			parent: fk,
			...(relationSpec.owned ? { owned: true as const } : {}),
			create: {
				columns: own,
				...(supplied.length === 0 ? {} : { filled: supplied })
			},
			...(verb === 'update' ? { update: { columns: own }, delete: true as const } : {}),
			...(free ? { link: true as const } : {}),
			...(free && verb === 'update' && relationSpec.optional ? { unlink: true as const } : {})
		};
	}
	return out;
}

/** Model field kinds as the ui catalog (stored FieldKind is Kind structurally). */
const decodeFieldsSchema = Schema.decodeUnknownEffect(FieldsSchema);
const fieldsOf = (entries: readonly (readonly [string, unknown])[]): Effect.Effect<Fields, FuselageError> =>
	decodeFieldsSchema(Object.fromEntries(entries)).pipe(
		Effect.mapError((error) => FuselageError.make('internal', 'derive', error.message, error))
	);
/** The system models the browser resolves as targets: the directory (pickers, `actor` operands) and stored files. */
const TARGETS = ['sys_user', 'sys_file', 'sys_invitation', 'approval_request'] as const;
/**
 * The caller's syncs on `c` for the view toolbar: a file sync's upload accept list (its parsers' extensions; default
 * xlsx and csv), whether the caller may import (create or update the model) and export (read it), and its required
 * context fields; a remote sync with a
 * `read`, and whether the caller may start it ("Sync now").
 */
function syncs_of(
	m: EngineManifest,
	a: Authority,
	c: string,
	reads: boolean
): Pick<ModelExposure, 'syncs'> {
	const ca = a.models[c];
	type Entry = NonNullable<ModelExposure['syncs']>[string];
	const held = Object.fromEntries(
		Object.entries(m.exposures[c]?.syncs ?? {}).flatMap(([name, s]): [string, Entry][] => {
			if (s.with === 'file') {
				const parsers = s.parser ?? ['xlsx', 'csv'];
				const formats =
					s.schema === undefined && s.write === true
						? (m.workspace.convert?.to ?? [])
						: parsers.flatMap((parser) =>
								['xlsx', 'csv', 'tsv', 'json', 'txt'].filter((format) => format === parser)
							);
				const context = Object.entries(s.context ?? {})
					.filter(([, k]) => k.optional !== true && k.default === undefined)
					.map(([f]) => f);
				return [
					[
						name,
						{
							kind: 'file',
							parser: parsers,
							...(a.actor.kind === 'member' &&
							(a.admin || (ca?.create.length ?? 0) > 0 || (ca?.update.length ?? 0) > 0)
								? { import: true }
								: {}),
							...(a.actor.kind === 'member' && reads ? { export: formats } : {}),
							...(context.length > 0 ? { context } : {})
						}
					]
				];
			}
			return s.read === true && reads && (a.admin || a.capabilities.syncs.includes(`${c}.${name}`))
				? [[name, { kind: 'remote', with: s.with }]]
				: [];
		})
	);
	return Object.keys(held).length === 0 ? {} : { syncs: held };
}
/**
 * A roll-up `sum` over a money field keeps its money: `money: { currency? }`, the child's literal code, or the child's currency
 * field when the parent has one of that name (the document's currency its lines copy); else the workspace default.
 */
function sumOf(
	m: EngineManifest,
	c: string,
	k: EngineManifest['models'][string]['fields'][string]
): unknown {
	if (k.kind !== 'sum') return k;
	const [rel, f] = k.of.split('.');
	if (rel === undefined || f === undefined) return k;
	const child = Object.entries(m.relationships)
		.find(([, r]) => r.inverse === rel && [r.to].flat().includes(c))?.[0]
		.split('.')[0];
	const of = child === undefined ? undefined : m.models[child]?.fields[f];
	if (of?.kind !== 'money') return k;
	const cur = of.currency;
	return {
		...k,
		money:
			cur !== undefined && (/^[A-Z]{3}$/.test(cur) || m.models[c]?.fields[cur]?.kind === 'currency')
				? { currency: cur }
				: {}
	};
}
/** How the caller's policies admit a verb: unconditionally, through a verdict/approval check, denied by policy, or undeclared by the model. */
const verbGrant = (
	declared: boolean,
	admin: boolean,
	arms: readonly { readonly check: boolean; readonly where?: unknown }[]
): ActionGrant => {
	if (!declared) return 'unsupported';
	if (admin) return 'allow';
	if (arms.length === 0) return 'denied';
	return arms.some((arm) => !arm.check && arm.where === undefined) ? 'allow' : 'conditional';
};

/**
 * The caller's models for ui: the model's label and search fields, the fields, one-relations and layers of the query
 * the caller's views read (`default` when granted, else the first named query it holds; `query` names a named one),
 * the other queries it holds (`queries`: a record view reads a row its view query misses through them), and the
 * create/update columns the caller holds.
 */
export const exposure = Effect.fn('fuselage.exposure')(function* (
	m: EngineManifest,
	a: Authority
): Effect.fn.Return<{ readonly [model: string]: ModelExposure }, FuselageError> {
	const catalogued = catalog_of(m);
	const instanceModel = SYSTEM.models['sys_integration'],
		instanceExposure = SYSTEM.exposures['sys_integration'];
	if (instanceModel === undefined || instanceExposure === undefined)
		return yield* fault('The native integration instance catalogue is missing.');
	const owner = SYSTEM.relationships['sys_integration.owner'];
	m = {
		...m,
		models: { ...m.models, sys_integration: instanceModel },
		exposures: { ...m.exposures, sys_integration: instanceExposure },
		relationships: {
			...m.relationships,
			...(owner === undefined ? {} : { 'sys_integration.owner': owner })
		}
	};
	const out: { [c: string]: ModelExposure } = {};
	for (const [c, spec] of Object.entries(m.exposures)) {
		const ca = a.models[c],
			model = m.models[c];
		const query = viewQuery(m, a, c);
		const reads = query !== undefined;
		const read = spec.queries[query ?? 'default'] ?? {};
		const writes = (['create', 'update'] as const).filter(
			(v) => spec[v] !== undefined && (a.admin || (ca?.[v].length ?? 0) > 0)
		);
		if (model === undefined || (!reads && writes.length === 0)) continue;
		// the root layer's fields in the query the caller's views read
		const declared = read[c]?.fields ?? [];
		const readable = (f: string) => reads && (declared === 'all' || declared.includes(f));
		const label_readable = (path: string) => {
			const [field = path, leaf] = path.split('.');
			if (leaf === undefined || m.relationships[`${c}.${field}`] === undefined)
				return readable(field);
			const layer = read[`${c}.${field}`];
			return layer !== undefined && (layer.fields === 'all' || layer.fields.includes(leaf));
		};
		// the columns this caller's own create/update arms admit: a column no held arm names is filled by the host
		const remote = syncFields(m, c);
		const owned = (manifestRelations(m).from.get(c) ?? [])
			.filter((relation) => relation.spec.owned)
			.map((relation) => relation.fk);
		const columns = (verb: 'create' | 'update') =>
			(admitted(a, c, spec[verb]?.columns ?? {}, verb, c) ?? []).filter(
				(field) => !remote.includes(field) && (verb !== 'update' || !owned.includes(field))
			);
		// a create-only caller (a visitor's application form) still sees the fields it writes
		const written = new Set(writes.flatMap(columns));
		const write_only = reads ? [...written].filter((field) => !readable(field)) : [];
		// a computed field reads like a stored one (a model `label` may name one), its kind the expression's
		const fields = [
			...Object.entries(model.fields).map(([f, k]) => [f, sumOf(m, c, k)] as const),
			...Object.entries(model.computed ?? {}).map(
				([f, x]) =>
					[
						f,
						{
							kind: x.kind,
							...(x.kind === 'decimal' ? { scale: x.scale ?? 0 } : {}),
							...(nullable_of_expr(x.expr, model) ? { optional: true as const } : {})
						}
					] as const
			)
		].filter(([f]) => readable(f) || written.has(f));
		const relations = (yield* Effect.forEach(
			Object.entries(m.relationships),
			([key, r]): Effect.Effect<readonly (readonly [string, Relation])[], FuselageError> => {
				const [from, fk] = key.split('.');
				if (from !== c || fk === undefined || !(readable(fk) || written.has(fk)))
					return Effect.succeed([]);
				return Effect.map(pickerWhere(r.where), (where) => [
						[
							fk,
							{
								targets: [r.to].flat(),
								...(r.optional === true ? { optional: true as const } : {}),
								...(r.inverse === undefined ? {} : { inverse: r.inverse }),
								// what a picker for this reference offers, as a write would accept it
								...(where === undefined ? {} : { where })
							}
						] as const
				]);
			}
		)).flat();
		// the root query's declared layers (one-level and nested dotted paths); the many-relations among top-level ones
		const layers = !reads
			? []
			: Object.keys(read).flatMap((path) => {
					const rel = path.startsWith(`${c}.`) ? path.slice(c.length + 1) : '';
					return rel === '' ? [] : [rel];
				});
		const many = layers.filter((rel) => !rel.includes('.') && manifestRelations(m).inverse.has(`${c}.${rel}`));
		const children = Object.fromEntries(
			Object.entries(m.relationships).flatMap(([key, relation]) =>
				relation.inverse !== undefined &&
				many.includes(relation.inverse) &&
				[relation.to].flat().includes(c)
					? [
							[
								relation.inverse,
								{
									model: key.slice(0, key.lastIndexOf('.')),
									parent: key.slice(key.lastIndexOf('.') + 1),
									...(relation.owned ? { owned: true as const } : {})
								}
							]
						]
					: []
			)
		);
		const readonly_fields = Object.fromEntries([
			...remote.filter(readable).map((field) => [field, 'sync_owned'] as const),
			...owned
				.filter((field) => readable(field) || relations.some(([fk]) => fk === field))
				.map((field) => [field, 'owned_parent'] as const)
		]);
		const locks = Object.values(model.locks ?? {});
		const indexes = reads
			? yield* Effect.forEach(Object.entries(model.search?.indexes ?? {}), ([n, x]) =>
					Effect.map(
						fieldsOf(Object.entries(x.input)),
						(input) => [n, { input, description: x.description }] as const
					)
				)
			: [];
		// non-hidden default-query fields omitted by the query this caller's views read: layout-preserving redacted placeholders
		const defaultDeclared = spec.queries['default']?.[c]?.fields ?? 'all';
		const inDefault = (f: string) => defaultDeclared === 'all' || defaultDeclared.includes(f);
		const isWide = (k: Kind): boolean =>
			['object', 'record', 'union', 'json', 'custom', 'point'].includes(k.kind) ||
			(k.kind === 'text' && (k.format === 'cel' || k.format === 'markdown'));
		const redactedEntries: (readonly [string, { readonly wide?: true; readonly label?: string }])[] =
			reads
				? [
						...Object.entries(model.fields).flatMap(([f, k]) =>
							k.hidden === true || !inDefault(f) || readable(f) || written.has(f)
								? []
								: [
										[
											f,
											{
												...(isWide(k) ? { wide: true as const } : {}),
												...(k.label === undefined ? {} : { label: k.label })
											}
										] as const
									]
						),
						...Object.entries(model.computed ?? {}).flatMap(([f]) =>
							!inDefault(f) || readable(f) || written.has(f) ? [] : ([[f, {}]] as const)
						),
						...Object.entries(m.relationships).flatMap(([key]) => {
							const [from, fk] = key.split('.');
							if (from !== c || fk === undefined || !inDefault(fk) || readable(fk) || written.has(fk))
								return [];
							return [[fk, {}]] as const;
						})
					]
				: [];
		const redacted = Object.fromEntries(redactedEntries);
		const others = recordQueries(m, a, c).slice(1);
		out[c] = {
			...(yield* labelMetadata(model, label_readable)),
			...(query === undefined || query === 'default' ? {} : { query }),
			...(others.length === 0 ? {} : { queries: others }),
			...(model.search?.semantic === undefined ? {} : { semantic: true as const }),
			...(catalogued.models.get(c)?.audit === true &&
			(a.admin || (query !== undefined && historyArms(a, c, query).length > 0))
				? {}
				: { audit: false as const }),
			fields: yield* fieldsOf(fields),
			...(write_only.length > 0 ? { write_only } : {}),
			...(redactedEntries.length > 0 ? { redacted } : {}),
			...(indexes.length > 0 ? { indexes: Object.fromEntries(indexes) } : {}),
			...(relations.length === 0 ? {} : { relations: Object.fromEntries(relations) }),
			...(layers.length === 0 ? {} : { layers }),
			...(many.length === 0 ? {} : { many, children }),
			...Object.fromEntries(
				writes.map((v) => {
					const filled = v === 'create' ? spec.create?.filled : undefined;
					const supplied = v === 'create'
						? [...new Set([...(filled?.[c] ?? []), ...initialStamps(m, c)])]
							.filter((field) => columns(v).includes(field))
						: [];
					const children = childInputs(m, a, c, spec[v]?.columns ?? {}, c, c, v, filled);
					return [
						v,
						{
							columns: columns(v),
							...(Object.keys(children).length === 0 ? {} : { with: children }),
							...(supplied.length === 0 ? {} : { filled: supplied })
						}
					];
				})
			),
			...(Object.keys(readonly_fields).length === 0 ? {} : { readonly_fields }),
			...(locks.length === 0 ? {} : { locks }),
			description: model.description,
			...(spec.delete !== undefined && (a.admin || (ca?.delete.length ?? 0) > 0)
				? { delete: true }
				: {}),
			...(spec.erase !== undefined && (a.admin || (ca?.erase.length ?? 0) > 0) ? { erase: true } : {}),
			grants: (() => {
				const conditionalCols = a.admin
					? []
					: columns('update').filter((field) => {
							const arms = (ca?.update ?? []).filter((arm) => arm.columns[c]?.includes(field));
							return arms.length > 0 && arms.every((arm) => arm.check || arm.where !== undefined);
						});
				const stateFields = Object.entries(model.fields)
					.filter(([f, k]) => k.kind === 'state' && readable(f))
					.map(([f]) => f);
				const movesEntries: (readonly [string, 'all' | readonly string[]])[] = stateFields.map((f) => [
					f,
					a.admin ? ('all' as const) : (ca?.moves[f] ?? [])
				]);
				return {
					create: verbGrant(spec.create !== undefined, a.admin, ca?.create ?? []),
					update: verbGrant(spec.update !== undefined, a.admin, ca?.update ?? []),
					delete: verbGrant(spec.delete !== undefined, a.admin, ca?.delete ?? []),
					...(conditionalCols.length > 0 ? { conditional_columns: conditionalCols } : {}),
					...(movesEntries.length > 0 ? { moves: Object.fromEntries(movesEntries) } : {})
				};
			})(),
			...syncs_of(m, a, c, reads)
		};
	}
	// the system targets a relation, an `id` input or a file field points at: the fields of the query the caller's grants
	// or the kernel directory let it read
	for (const c of TARGETS) {
		const query = viewQuery(m, a, c);
		if (query === undefined) continue;
		const model = SYSTEM.models[c], spec = SYSTEM.exposures[c];
		if (model === undefined || spec === undefined) return yield* fault(`The native catalogue is missing '${c}'.`);
		const read = spec.queries[query]?.[c]?.fields ?? [];
		const shown = (f: string) => read === 'all' || read.includes(f);
		const readable = Object.entries(model.fields).filter(([f]) => shown(f));
		const relations = Object.entries(SYSTEM.relationships).flatMap(([key, relation]) => {
			const [from, field] = key.split('.');
			return from === c && field !== undefined && shown(field)
				? ([
						[
							field,
							{
								targets: [relation.to].flat(),
								...(relation.optional === true ? { optional: true as const } : {})
							}
						]
					] as const)
				: [];
		});
		out[c] = {
			...(yield* labelMetadata(model, shown)),
			...(c === 'approval_request' && shown('model') && shown('record')
				? { search: ['$label', 'model'] }
				: {}),
			...(query === 'default' ? {} : { query }),
			fields: yield* fieldsOf(readable),
			...(relations.length > 0 ? { relations: Object.fromEntries(relations) } : {})
		};
	}
	return out;
});
