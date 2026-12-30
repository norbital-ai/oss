// Native compiled model metadata. The authoring module imports only its types; executable codecs stay off the guest edge.
import { Predicate, Record as EffectRecord, Result, Schema } from 'effect';
import { FieldData, ModelFieldData } from './field-data.ts';
import { ExprSchema, computed_field, computed_expr, SYSTEM_COLUMNS } from '@norbital-ai/store';
import {
	column_layers,
	exclude_fields,
	LAYER_MAX_DEPTH,
	type ExposureSpec,
	type ModelParts,
	type ModelSpec,
	type QueryLayers,
	type SearchIndexSpec,
	type SyncEntry
} from './model.ts';
import type { RelationshipSpec } from './names.ts';

const ModelFields = Schema.Record(Schema.String, FieldData);
const ModelStrings = Schema.Array(Schema.String);
const ModelMarker = Schema.optionalKey(Schema.Literal(true));
const SearchIndexData = Schema.Struct({
	description: Schema.String,
	dim: Schema.Number,
	metric: Schema.Literals(['l2', 'cosine', 'ip']),
	field: Schema.optionalKey(Schema.String),
	input: ModelFields,
	candidates: Schema.optionalKey(
		Schema.Literals([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
	),
	rerank: ModelMarker
});
const ModelMetadata = {
	/** What a record is, for people and the agent. */
	description: Schema.String,
	/** The previous model name, preserved by a schema rename. */
	was: Schema.optionalKey(Schema.String),
	icon: Schema.optionalKey(Schema.String),
	/**
	 * Pure CEL over `record`: the one identifier for record titles, the primary table column, board cards, pickers,
	 * references, approval requests and record search in Find and the agent (explicit titles and snippets override it).
	 * An own-field label is a generated `fus_record_label` column in the row's text search document, recomputed on
	 * every write; changing the expression migrates existing rows. One-hop ref fields resolve at read time from the
	 * selected query under its grants, unstored; a hidden dependency shows the id. Use conditionals for optional values
	 * (`record.name != null ? record.name : 'Unnamed'`) and `string(...)` for numbers; clocks and `actor` are excluded.
	 * Omitted, records show their id, and record search needs a `text` index.
	 * @example
	 * record_label: "record.code + ' · ' + record.name"
	 */
	record_label: Schema.optionalKey(Schema.String)
};
const SystemTableData = Schema.Struct({
	primary: Schema.Union([
		Schema.Literals(['text', 'uuid', 'identity']),
		Schema.Struct({ field: Schema.String })
	]),
	identity: Schema.optionalKey(Schema.String)
});
/** Native storage metadata shares the canonical kind and expression codecs; author literals retain their narrower checks. */
export const ModelData = Schema.Struct({
	...ModelMetadata,
	fields: Schema.Record(Schema.String, ModelFieldData),
	key: Schema.optionalKey(ModelStrings),
	unique: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				fields: ModelStrings,
				where: Schema.optionalKey(Schema.JsonObject),
				name: Schema.optionalKey(Schema.String),
				import_key: ModelMarker
			})
		)
	),
	indexes: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				on: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ lower: Schema.String })])),
				unique: ModelMarker,
				where: Schema.optionalKey(Schema.JsonObject)
			})
		)
	),
	check: Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject)),
	locks: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Struct({
				where: Schema.JsonObject,
				except: Schema.optionalKey(ModelStrings)
			})
		)
	),
	no_overlap: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				key: ModelStrings,
				period: Schema.String,
				where: Schema.optionalKey(Schema.JsonObject),
				name: Schema.optionalKey(Schema.String)
			})
		)
	),
	computed: Schema.optionalKey(Schema.Record(Schema.String, computed_field({ expr: ExprSchema }))),
	search: Schema.optionalKey(
		Schema.Struct({
			text: ModelStrings,
			semantic: Schema.optionalKey(
				Schema.Struct({ fields: ModelStrings, model: Schema.String, dim: Schema.Number })
			),
			indexes: Schema.optionalKey(Schema.Record(Schema.String, SearchIndexData))
		})
	),
	/** Each named constraint's refusal message: a catalogue key, rendered as a refusal's (no schema effect). */
	messages: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	/** Native physical keys and numbered fields, never a workspace authoring option. */
	table: Schema.optionalKey(SystemTableData)
});
/** Native sync data; guest bodies are markers, never executable manifest values. */
export const SyncData = Schema.Struct({
	with: Schema.String,
	parser: Schema.optionalKey(
		Schema.Array(
			Schema.Union([
				Schema.String,
				Schema.Struct({ type: Schema.String, extensions: ModelStrings })
			])
		)
	),
	schema: Schema.optionalKey(ModelFields),
	context: Schema.optionalKey(ModelFields),
	partitions: Schema.optionalKey(Schema.String),
	report_observation: Schema.optionalKey(Schema.Boolean),
	initialize: Schema.optionalKey(Schema.Literals(['all', 'unbound'])),
	batch: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
	/** A remote sync's: the policies its pages are written as. */
	policies: Schema.optionalKey(Schema.Array(Schema.String)),
	/** Member policies allowed to manually trigger "Sync now" / `ctx.sync_control` on this remote read sync. */
	starters: Schema.optionalKey(Schema.Array(Schema.String)),
	read: ModelMarker,
	write: ModelMarker
});

export const ConstraintData = /* @__PURE__ */ (() => {
	const where = Schema.Record(Schema.String, Schema.Json);
	const optionalWhere = Schema.optionalKey(where);
	const fields = Schema.Array(Schema.String);
	const message = Schema.optionalKey(Schema.String);
	return Schema.Record(
		Schema.String,
		Schema.Union([
			Schema.Struct({
				unique: Schema.NonEmptyArray(Schema.String),
				where: optionalWhere,
				import_key: Schema.optionalKey(Schema.Literal(true)),
				message
			}),
			Schema.Struct({ check: where, message }),
			Schema.Struct({ no_overlap: Schema.String, per: fields, where: optionalWhere, message }),
			Schema.Struct({ locked: where, except: Schema.optionalKey(fields), message })
		])
	);
})();

/** Native relation metadata is shared by lowering and artifact decoding. */
export const RelationshipData = Schema.Struct({
	/** The previous field name, preserved by a schema rename. */
	was: Schema.optionalKey(Schema.String),
	to: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
	inverse: Schema.optionalKey(Schema.String),
	optional: ModelMarker,
	default: Schema.optionalKey(Schema.Struct({ var: Schema.Literals(['actor.id', 'actor.party']) })),
	on_delete: Schema.optionalKey(Schema.Literals(['restrict', 'cascade', 'set_null'])),
	owned: ModelMarker,
	where: Schema.optionalKey(Schema.JsonObject)
});
const SourceIndexData = Schema.Union([
	Schema.Struct({
		on: Schema.Array(Schema.Union([Schema.String, Schema.Struct({ lower: Schema.String })])),
		unique: ModelMarker,
		where: Schema.optionalKey(Schema.JsonObject)
	}),
	Schema.Struct({ text: ModelStrings }),
	Schema.Struct({
		semantic: Schema.Struct({ fields: ModelStrings, model: Schema.String, dim: Schema.Number })
	}),
	Schema.Struct({
		description: Schema.String,
		dim: Schema.Number,
		metric: Schema.Literals(['l2', 'cosine', 'ip']),
		vector: Schema.Unknown,
		probe: Schema.Unknown,
		input: ModelFields,
		rerank: Schema.optionalKey(Schema.Unknown),
		candidates: SearchIndexData.fields.candidates
	})
]);
/** Bodies and unresolved trees remain unknown until their owning compiler/lowerer validates them; no claimed literal type. */
const SourceModelData = Schema.Struct({
	...ModelMetadata,
	fields: Schema.Record(
		Schema.String,
		Schema.Union([ModelFieldData, computed_field({ computed: Schema.String })])
	),
	constraints: Schema.optionalKey(ConstraintData),
	indexes: Schema.optionalKey(Schema.Record(Schema.String, SourceIndexData)),
	queries: Schema.optionalKey(
		Schema.StructWithRest(Schema.Struct({ default: Schema.Unknown }), [
			Schema.Record(Schema.String, Schema.Unknown)
		])
	),
	create: Schema.optionalKey(
		Schema.StructWithRest(
			Schema.Struct({
				filled: Schema.optionalKey(Schema.Unknown),
				transform: Schema.optionalKey(Schema.Unknown),
				effect: Schema.optionalKey(Schema.Unknown)
			}),
			[Schema.Record(Schema.String, Schema.Unknown)]
		)
	),
	update: Schema.optionalKey(
		Schema.StructWithRest(
			Schema.Struct({
				transform: Schema.optionalKey(Schema.Unknown),
				effect: Schema.optionalKey(Schema.Unknown)
			}),
			[Schema.Record(Schema.String, Schema.Unknown)]
		)
	),
	delete: Schema.optionalKey(
		Schema.Struct({
			transform: Schema.optionalKey(Schema.Unknown),
			effect: Schema.optionalKey(Schema.Unknown)
		})
	),
	erase: Schema.optionalKey(Schema.Struct({ fields: ModelStrings })),
	/** Each `+<sync>.sync.ts` beside the model, merged in by the compiler (`with_syncs`). */
	syncs: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Struct({
				with: Schema.String,
				parser: Schema.optionalKey(
					Schema.Array(
						Schema.Union([
							Schema.String,
							Schema.Struct({
								type: Schema.String,
								extensions: ModelStrings,
								parse: Schema.Unknown
							})
						])
					)
				),
				schema: Schema.optionalKey(ModelFields),
				context: Schema.optionalKey(ModelFields),
				partitions: Schema.optionalKey(Schema.String),
				report_observation: Schema.optionalKey(Schema.Boolean),
				initialize: Schema.optionalKey(Schema.Literals(['all', 'unbound'])),
				batch: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
				policies: Schema.optionalKey(Schema.Array(Schema.String)),
				starters: Schema.optionalKey(Schema.Array(Schema.String)),
				read: Schema.optionalKey(Schema.Unknown),
				write: Schema.optionalKey(Schema.Unknown)
			})
		)
	)
});
const decodeSourceModel = Schema.decodeUnknownResult(SourceModelData, {
	onExcessProperty: 'error'
});
const decodeSystemModel = Schema.decodeUnknownSync(
	Schema.Struct({
		...SourceModelData.fields,
		table: SystemTableData
	}),
	{ onExcessProperty: 'error' }
);
const decodeRelationship = Schema.decodeUnknownSync(RelationshipData, {
	onExcessProperty: 'error'
});
const decodeWhere = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json));
const decodeStrings = Schema.decodeUnknownResult(ModelStrings);
const QueryFields = Schema.Union([Schema.Literal('all'), ModelStrings]);
const decodeQueryFields = Schema.decodeUnknownResult(QueryFields);

/** An erase's personal fields: at least one, each a stored own value (no single ref, counter, roll-up or state). */
function erase_fields(
	name: string,
	fields: (typeof SourceModelData.Type)['fields'],
	named: readonly string[]
): readonly string[] {
	if (named.length === 0)
		throw new Error(
			`model '${name}': erase.fields names the personal fields an anonymise may overwrite`
		);
	for (const field of named) {
		const kind = fields[field];
		if (
			kind === undefined ||
			'computed' in kind ||
			(kind.kind === 'ref' && kind.many !== true) ||
			['seq', 'sum', 'count', 'state'].includes(kind.kind)
		)
			throw new Error(
				`model '${name}': erase.fields: '${field}' is no stored own value of ${name} (a ref, counter, roll-up, state or computed field is not erased)`
			);
	}
	return named;
}
/**
 * Splits a model literal into storage (`ModelSpec`, refs removed), its refs (`RelationshipSpec` by `'<name>.<field>'`) and,
 * when it declares `queries.default`, its exposure (`ExposureSpec`). Query trees become native read paths and
 * a body (a function or the check serializer's `true`) becomes its marker.
 */
export function split_model(name: string, source: unknown): ModelParts {
	const decoded = decodeSourceModel(source);
	if (Result.isFailure(decoded)) throw new Error(`model '${name}': ${decoded.failure.message}`);
	return model_parts(name, decoded.success);
}
/** Built-in tables share ordinary lowering after their separate physical metadata has been decoded. */
export function split_system_model(name: string, source: unknown): ModelParts {
	const { table, ...literal } = decodeSystemModel(source);
	const parts = model_parts(name, literal);
	return { ...parts, model: { ...parts.model, table } };
}
function model_parts(name: string, literal: typeof SourceModelData.Type): ModelParts {
	const {
		fields,
		constraints,
		indexes,
		queries,
		create,
		update,
		delete: del,
		erase,
		syncs,
		...storage
	} = literal;
	const own: Record<string, ModelSpec['fields'][string]> = {};
	const computed: Record<string, NonNullable<ModelSpec['computed']>[string]> = {};
	const relationships: { [key: string]: RelationshipSpec } = {};
	const text_field = (field: string) =>
		['text', 'enum', 'state', 'currency'].includes(fields[field]?.kind ?? '');
	for (const [field, kind] of Object.entries(fields)) {
		if ('computed' in kind) {
			const { computed: expression, ...own } = kind;
			computed[field] = {
				...own,
				expr: Result.getOrThrowWith(
					Result.try(() => computed_expr(expression, text_field)),
					(error) =>
						new Error(
							`model '${name}': field '${field}': ${error instanceof Error ? error.message : String(error)}`
						)
				)
			};
		} else if (kind.kind !== 'ref') own[field] = kind;
		else if (kind.many === true) {
			const { on_delete, owned, inverse, where, ...value } = kind;
			if (on_delete !== undefined || owned === true || inverse !== undefined)
				throw new Error(`'${name}.${field}': many references are inline values`);
			own[field] = {
				...value,
				...(where === undefined ? {} : { where: decodeWhere(where) })
			};
		} else {
			const { kind: _ref, ...relationship } = kind;
			relationships[`${name}.${field}`] = decodeRelationship(relationship);
		}
	}
	type RuleData = Pick<ModelSpec, 'key' | 'unique' | 'check' | 'no_overlap' | 'locks' | 'messages'>;
	const rules: { -readonly [K in keyof RuleData]: RuleData[K] } = {};
	if (constraints !== undefined) {
		const unique: NonNullable<ModelSpec['unique']>[number][] = [];
		const check: Record<string, NonNullable<ModelSpec['check']>[string]> = {};
		const no_overlap: NonNullable<ModelSpec['no_overlap']>[number][] = [];
		const locks: Record<string, NonNullable<ModelSpec['locks']>[string]> = {};
		const messages: Record<string, string> = {};
		for (const [rule, constraint] of Object.entries(constraints)) {
			if (constraint.message !== undefined) messages[rule] = constraint.message;
			if ('unique' in constraint) {
				const { unique: fields, where, import_key } = constraint;
				if (import_key === true) {
					if (rules.key !== undefined)
						throw new Error(`model '${name}': only one unique constraint may be the import_key`);
					if (where !== undefined)
						throw new Error(`model '${name}': import_key '${rule}' cannot be partial`);
					rules.key = fields;
				}
				unique.push({
					fields,
					name: rule,
					...(where === undefined ? {} : { where }),
					...(import_key === undefined ? {} : { import_key })
				});
			} else if ('check' in constraint) {
				check[rule] = constraint.check;
			} else if ('no_overlap' in constraint) {
				const { no_overlap: period, per: key, where } = constraint;
				no_overlap.push({ key, period, name: rule, ...(where === undefined ? {} : { where }) });
			} else {
				const { locked: where, except } = constraint;
				locks[rule] = { where, ...(except === undefined ? {} : { except }) };
			}
		}
		if (unique.length > 0) rules.unique = unique;
		if (Object.keys(check).length > 0) rules.check = check;
		if (no_overlap.length > 0) rules.no_overlap = no_overlap;
		if (Object.keys(locks).length > 0) rules.locks = locks;
		if (Object.keys(messages).length > 0) rules.messages = messages;
	}
	const physical: NonNullable<ModelSpec['indexes']>[number][] = [];
	const text = new Set<string>();
	let semantic: NonNullable<ModelSpec['search']>['semantic'];
	const searches: Record<string, SearchIndexSpec> = {};
	for (const [index, entry] of Object.entries(indexes ?? {})) {
		if ('on' in entry) physical.push(entry);
		else if ('text' in entry) for (const field of entry.text) text.add(field);
		else if ('semantic' in entry) {
			if (semantic !== undefined) throw new Error(name + ': declare one semantic index');
			semantic = entry.semantic;
		} else {
			if (index === 'semantic')
				throw new Error(name + ": 'semantic' is reserved for semantic search");
			searches[index] = {
				description: entry.description,
				dim: entry.dim,
				metric: entry.metric,
				input: entry.input,
				...(typeof entry.vector === 'string' ? { field: entry.vector } : {}),
				...(entry.candidates === undefined ? {} : { candidates: entry.candidates }),
				...(entry.rerank === undefined ? {} : { rerank: true })
			};
		}
	}
	const stored: ModelSpec = {
		...storage,
		...rules,
		fields: own,
		...(Object.keys(computed).length === 0 ? {} : { computed }),
		...(physical.length === 0 ? {} : { indexes: physical }),
		...(text.size === 0 && semantic === undefined && Object.keys(searches).length === 0
			? {}
			: {
					search: {
						text: [...text],
						...(semantic === undefined ? {} : { semantic }),
						...(Object.keys(searches).length === 0 ? {} : { indexes: searches })
					}
				})
	};
	if (queries === undefined) {
		if (syncs !== undefined)
			throw new Error(`${name}: a sync exchanges an exposed model's rows; declare queries.default`);
		if (erase !== undefined)
			throw new Error(`${name}: erase is an exposed model's write; declare queries.default`);
		return { model: stored, relationships };
	}
	const { default: defaultQuery, ...named } = queries;
	const allFields = Object.keys(fields);
	const writable = (upd: boolean) =>
		Object.entries(fields).flatMap(([f, k]) =>
			'computed' in k ||
			k.kind === 'seq' ||
			k.kind === 'sum' ||
			k.kind === 'count' ||
			(upd && k.kind === 'ref' && k.owned === true)
				? []
				: [f]
		);
	const columns = [...new Set([...allFields, ...SYSTEM_COLUMNS])];
	const layersOf = (query: unknown): QueryLayers => {
		const layers: Record<string, { fields: 'all' | readonly string[] }> = {};
		const add = (path: string, layer: unknown, depth: number) => {
			if (layer === 'all' && depth <= LAYER_MAX_DEPTH) {
				layers[path] = { fields: 'all' };
				return;
			}
			if (depth > LAYER_MAX_DEPTH || !Predicate.isReadonlyObject(layer) || Array.isArray(layer))
				throw new Error(
					`${path}: expected a joined relation at most ${LAYER_MAX_DEPTH} levels deep`
				);
			const raw = layer['fields'];
			if (
				Predicate.isReadonlyObject(raw) &&
				!Array.isArray(raw) &&
				Object.keys(raw).length === 1 &&
				'exclude' in raw
			) {
				if (depth !== 1) throw new Error(`${path}: { exclude } is root-only`);
				const ex = decodeStrings(raw['exclude']);
				if (Result.isFailure(ex))
					throw new Error(`${path}: a query's fields: ${ex.failure.message}`);
				layers[path] = { fields: exclude_fields(columns, ex.success, path) };
			} else {
				const parsed = decodeQueryFields(raw);
				if (Result.isFailure(parsed))
					throw new Error(`${path}: a query's fields: ${parsed.failure.message}`);
				layers[path] = { fields: parsed.success };
			}
			for (const [relation, child] of Object.entries(layer)) {
				if (relation === 'fields') continue;
				if (relation.includes('.')) throw new Error(`${path}.${relation}: nest the relation`);
				add(`${path}.${relation}`, child, depth + 1);
			}
		};
		add(name, query, 1);
		return layers;
	};
	const exposure: ExposureSpec = {
		queries: { default: layersOf(defaultQuery), ...EffectRecord.map(named, layersOf) },
		...(create === undefined
			? {}
			: {
					create: {
						columns: column_layers(
							name,
							create,
							['filled', 'transform', 'effect'],
							'create',
							writable(false)
						),
						...(create.filled === undefined
							? {}
							: { filled: column_layers(name, create.filled, [], 'create.filled') }),
						...(create.transform === undefined ? {} : { transform: true }),
						...(create.effect === undefined ? {} : { effect: true })
					}
				}),
		...(update === undefined
			? {}
			: {
					update: {
						columns: column_layers(name, update, ['transform', 'effect'], 'update', writable(true)),
						...(update.transform === undefined ? {} : { transform: true }),
						...(update.effect === undefined ? {} : { effect: true })
					}
				}),
		...(del === undefined
			? {}
			: {
					delete: {
						...(del.transform === undefined ? {} : { transform: true }),
						...(del.effect === undefined ? {} : { effect: true })
					}
				}),
		...(erase === undefined ? {} : { erase: { fields: erase_fields(name, fields, erase.fields) } }),
		...(syncs === undefined
			? {}
			: {
					syncs: EffectRecord.map(syncs, (x): SyncEntry => ({
						with: x.with,
						...(x.parser === undefined
							? {}
							: {
									parser: x.parser.map((p) =>
										typeof p === 'string' ? p : { type: p.type, extensions: p.extensions }
									)
								}),
						...(x.schema === undefined ? {} : { schema: x.schema }),
						...(x.context === undefined ? {} : { context: x.context }),
						...(x.partitions === undefined ? {} : { partitions: x.partitions }),
						...(x.report_observation ? { report_observation: true } : {}),
						...(x.initialize === undefined ? {} : { initialize: x.initialize }),
						...(x.batch === undefined ? {} : { batch: x.batch }),
						...(x.policies === undefined ? {} : { policies: x.policies }),
						...(x.starters === undefined ? {} : { starters: x.starters }),
						...(x.read === undefined ? {} : { read: true }),
						...(x.write === undefined ? {} : { write: true })
					}))
				})
	};
	return { model: stored, relationships, exposure };
}
