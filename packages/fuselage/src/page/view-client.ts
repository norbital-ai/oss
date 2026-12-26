// Native controls share the page transport without choosing an unrelated result type or exposing native reads to authors.
import { Array as Arr, Effect, Result, Schema, SchemaGetter } from 'effect';
import { KindSchema, type Value } from '@norbital-ai/store/kind';
import type { Json } from '@norbital-ai/store';
import type {
	ModelExposure,
	RecordOf,
	RowOf,
	SourceColumns,
	SourceRow,
	ViewFuselage,
	ViewSource
} from '@norbital-ai/ui';
import { unref } from '@norbital-ai/ui/read';
import { ReadFailed } from '../decl/errors.ts';
import { read_answer, aggregate_answer, query_levels, type ReadCatalog } from '../protocol/read-answer.ts';
import { kind_value } from '../protocol/output-contract.ts';
import { HistoryRevisionSchema, HistorySnapshotSchema } from '../protocol/record-contracts.ts';
import { acts_of } from '../decl/runtime/writer.ts';
import type { Fuselage } from './fuselage.ts';
import type { WireRead } from '../protocol/wire.ts';
import type { Query } from './page-fuselage.ts';
import { RunsReadAnswer } from '../shell/api-types.ts';
import type { Runs } from '../decl/workspace-client.ts';

type ModelKey = Parameters<ViewFuselage['model_query']>[0];
type Pages = Effect.Success<ReturnType<ViewFuselage['query']>>;
type Row = Pages[string]['rows'][number];
type ModelRow<C, M> = (M extends 'record' ? RecordOf<C> : RowOf<C>) & Row;
type ModelPages<C, M> = Readonly<
	Record<string, Omit<Pages[string], 'rows'> & { rows: readonly ModelRow<C, M>[] }>
>;
type SourcePages<S> = Readonly<
	Record<
		string,
		Omit<Pages[string], 'rows'> & { rows: readonly (SourceRow<S> & Partial<SourceColumns<S>>)[] }
	>
>;
type Host = Omit<
	ViewFuselage,
	'query' | 'model_query' | 'source_query' | 'project_record' | 'aggregate' | 'history' | 'act' | 'acts_of' | 'runs'
> &
	Pick<Fuselage, 'native_query' | 'native_act'> &
	// (a member's client in a browser; a visitor's and a server's have neither)
	Partial<Pick<Fuselage, 'observe'>> & { readonly runs?: Runs };

const Values = Schema.Record(Schema.String, Schema.Json);
const Row = Schema.StructWithRest(Schema.Struct({ id: Schema.String }), [Values]);
const Page = <S extends Schema.Top>(row: S) =>
	Schema.Struct({
		rows: Schema.Array(row),
		next: Schema.NullOr(Schema.String),
		total: Schema.optionalKey(Schema.Number)
	});
const Buckets = Page(Values);
const Pages = Schema.Record(Schema.String, Page(Row));
const isObject = (value: Json | undefined): value is Readonly<Record<string, Json>> =>
	value !== undefined && value !== null && typeof value === 'object' && !Array.isArray(value);
const isList = (value: Json | undefined): value is readonly Json[] => Array.isArray(value);
const refused = (message: string): never => {
	throw new ReadFailed({ code: 'protocol', message });
};
const kindText = Schema.encodeSync(KindSchema);
const sameKind = (left: Parameters<typeof kindText>[0], right: Parameters<typeof kindText>[0]) =>
	JSON.stringify(kindText(left)) === JSON.stringify(kindText(right));

/** The private UI boundary: author queries keep their literal request inference on the original client. */
export function view_client(
	client: Host,
	read_catalog: ReadCatalog,
	catalog: Readonly<Record<string, ModelExposure>>
): ViewFuselage {
	const { observe } = client;
	/** A model view's row: the wire codec of the fields its query `name` promises, the same codecs every read answer uses. */
	const model_wire = (model: ModelKey, mode: 'list' | 'record', name = 'default') => {
		const level = query_levels(read_catalog, model, name)?.[model];
		if (level === undefined)
			return refused(
				`The query '${name}' of '${model}' is not granted for this model view.`
			);
		const required = mode === 'record' ? Object.keys(level.fields) : level.list_fields;
		const fields = Object.fromEntries(
			required.map((field) => {
				const kind = level.fields[field];
				if (kind === undefined)
					return refused(`No declared schema exists for '${model}.${field}'.`);
				return [field, kind_value(kind)];
			})
		);
		return Schema.StructWithRest(Schema.Struct(fields), [Values]);
	};
	/** Rows already decoded by their read answer validate on the codecs' type side. */
	const model_row = <C extends ModelKey, M extends 'list' | 'record'>(
		model: C,
		mode: M,
		name = 'default'
	) => {
		const shape = Schema.toType(model_wire(model, mode, name)),
			complete = Schema.is(shape);
		// Both the declared fields and the generated row type come from this supplied model, never an independent T.
		return shape.pipe(
			Schema.decodeTo(Schema.declare((value: unknown): value is ModelRow<C, M> => complete(value)))
		);
	};
	const native = <A>(read: WireRead, schema: Schema.Decoder<A>): Query<A> =>
		client.native_query(read, schema);
	const pages = (request: Readonly<Record<string, Json>>) =>
		Schema.suspend(() => read_answer(read_catalog, request).pipe(Schema.decodeTo(Pages)));
	const query: ViewFuselage['query'] = (request) =>
		client.native_query({ m: 'view', a: [request] }, pages(request));
	const permitted_query: ViewFuselage['permitted_query'] = (request, permissions) =>
		client.native_query({ m: 'view', a: [request], permissions }, pages(request));
	const project_record = <C extends ModelKey>(
		model: C,
		record: Row,
		name?: string
	): ModelRow<C, 'record'> | null => {
		const read = name ?? catalog[model]?.query ?? 'default';
		if (query_levels(read_catalog, model, read)?.[model] === undefined) return null;
		const decoded = Schema.decodeUnknownResult(model_row(model, 'record', read))(record);
		return Result.isSuccess(decoded) ? decoded.success : null;
	};

	function model_read<C extends ModelKey, M extends 'list' | 'record'>(
		model: C,
		request: Readonly<Record<string, Json>>,
		mode: M
	) {
		// a model view reads the caller's view query, as `query` and `aggregate` do: `default` when held, else a named one
		const original = request[model],
			view = catalog[model]?.query ?? 'default',
			defaults = query_levels(read_catalog, model, view)?.[model];
		const required =
			defaults === undefined
				? undefined
				: mode === 'record'
					? Object.keys(defaults.fields)
					: defaults.list_fields;
		const prepared =
			required === undefined || !isObject(original)
				? request
				: {
						...request,
						[model]: {
							...original,
							query: original['query'] ?? view,
							...(isList(original['fields'])
								? {
										fields: [...new Set<Json>([...original['fields'], ...required])]
									}
								: {})
						}
					};
		const schema = Schema.suspend(() => {
			if (defaults === undefined || required === undefined)
				return refused(
					`The query '${view}' of '${model}' is not granted for this model view.`
				);
			if (Object.keys(prepared).length !== 1 || !isObject(original))
				return refused('A model view must read exactly its own model root.');
			const name = original['query'] ?? view;
			if (typeof name !== 'string') return refused('The model view query is not named.');
			const selected = query_levels(read_catalog, model, name)?.[model];
			const picked = Arr.isArray(original['fields'])
				? original['fields'].filter((field): field is string => typeof field === 'string')
				: [];
			for (const field of new Set([
				...required,
				...picked.filter((field) => defaults.fields[field] !== undefined)
			])) {
				const expected = defaults.fields[field],
					actual = selected?.fields[field];
				if (expected === undefined || actual === undefined || !sameKind(expected, actual))
					return refused(`'${model}.${name}' cannot supply the model view field '${field}'.`);
			}
			const pages = read_answer(read_catalog, prepared).pipe(Schema.decodeTo(Pages));
			const normalized = pages.pipe(
				Schema.decodeTo(Pages, {
					decode: SchemaGetter.transform((answer) =>
						Object.fromEntries(
							Object.entries(answer).map(([root, page]) => [
								root,
								{
									...page,
									rows: unref(catalog, root, Object.keys(catalog[root]?.relations ?? {}), page.rows)
								}
							])
						)
					),
					encode: SchemaGetter.forbiddenEncoding
				})
			);
			return normalized.pipe(
				Schema.decodeTo(Schema.Struct({ [model]: Page(model_row(model, mode, view)) }))
			);
		});
		return { prepared, schema };
	}
	function model_query<C extends ModelKey>(
		model: C,
		request: Readonly<Record<string, Json>>,
		mode: 'list'
	): Query<ModelPages<C, 'list'>>;
	function model_query<C extends ModelKey>(
		model: C,
		request: Readonly<Record<string, Json>>,
		mode: 'record'
	): Query<ModelPages<C, 'record'>>;
	function model_query<C extends ModelKey, M extends 'list' | 'record'>(
		model: C,
		request: Readonly<Record<string, Json>>,
		mode: M
	) {
		const { prepared, schema } = model_read(model, request, mode);
		return client.native_query({ m: 'view', a: [prepared] }, schema);
	}
	function source_query<S extends ViewSource>(
		source: S,
		request: Readonly<Record<string, Json>>
	): Query<SourcePages<S>> {
		if (typeof source !== 'string') return refused('A model-source read requires a model source.');
		const { prepared, schema } = model_read(source, request, 'list');
		const valid = Schema.is(Schema.toType(schema));
		return client.native_query(
			{ m: 'view', a: [prepared] },
			schema.pipe(
				Schema.decodeTo(Schema.declare((value: unknown): value is SourcePages<S> => valid(value)))
			)
		);
	}

	function aggregate(
		model: string,
		args: Record<string, Value> & { readonly by: Value }
	): Query<typeof Buckets.Type>;
	function aggregate(model: string, args: Value): Query<typeof Values.Type | typeof Buckets.Type>;
	function aggregate(model: string, args: Value) {
		const wire = args;
		const grouped = isObject(wire) && Object.hasOwn(wire, 'by');
		return grouped
			? native(
					{ m: 'aggregate', a: [model, wire] },
					Schema.suspend(() =>
						aggregate_answer(read_catalog, model, args).pipe(Schema.decodeTo(Buckets))
					)
				)
			: native(
					{ m: 'aggregate', a: [model, wire] },
					Schema.suspend(() =>
						aggregate_answer(read_catalog, model, args).pipe(Schema.decodeTo(Values))
					)
				);
	}
	function history<C extends ModelKey>(
		model: C,
		id: string,
		options: { at?: Json; name?: string; view: true }
	): Query<
		| (typeof HistorySnapshotSchema.Type & { readonly projection: ModelRow<C, 'record'> | null })
		| null
	>;
	function history(
		model: string,
		id: string,
		options?: { at?: Json; name?: string }
	): Query<readonly (typeof HistoryRevisionSchema.Type)[]>;
	function history<C extends ModelKey>(
		model: C,
		id: string,
		options: { at?: Json; name?: string; view?: true } = {}
	) {
		const snapshot = Schema.NullOr(HistorySnapshotSchema);
		const projected = Schema.suspend(() => {
			const name = options.name ?? catalog[model]?.query ?? 'default';
			const row =
				query_levels(read_catalog, model, name)?.[model] === undefined
					? undefined
					: model_row(model, 'record', name);
			// stored values are wire JSON; the projected field then holds the decoded row
			const record =
				row === undefined
					? undefined
					: model_wire(model, 'record', name).pipe(Schema.decodeTo(row));
			return snapshot.pipe(
				Schema.decodeTo(
					Schema.NullOr(
						Schema.Struct({
							...HistorySnapshotSchema.fields,
							projection: row === undefined ? Schema.Null : Schema.NullOr(row)
						})
					),
					{
						decode: SchemaGetter.transform((value) => {
							if (value === null) return null;
							if (record === undefined) return { ...value, projection: null };
							const decoded = Schema.decodeUnknownResult(record)(value.compatible);
							return { ...value, projection: Result.isSuccess(decoded) ? decoded.success : null };
						}),
						encode: SchemaGetter.forbiddenEncoding
					}
				)
			);
		});
		return options.view === true
			? native({ m: 'history', a: [model, id, options] }, projected)
			: native(
					{ m: 'history', a: [model, id, options] },
					Schema.Array(HistoryRevisionSchema)
				);
	}
	return {
		refresh: client.refresh,
		query,
		permitted_query,
		model_query,
		source_query,
		project_record,
		aggregate,
		history,
		clock: client.clock,
		act: client.native_act,
		acts_of,
		run: client.run,
		sync_control: client.sync_control,
		file_url: client.file_url,
		approvals: client.approvals,
		actor: client.actor,
		locale: client.locale,
		t: client.t,
		...(client.delete_verdict === undefined ? {} : { delete_verdict: client.delete_verdict }),
		...(client.restore === undefined ? {} : { restore: client.restore }),
		...(client.runs === undefined || observe === undefined
			? {}
			: {
					runs: { list: (read) => observe({ read: { m: 'runs', a: [read] } }, RunsReadAnswer) }
				}),
		...(client.describe === undefined ? {} : { describe: client.describe }),
		...(client.options === undefined ? {} : { options: client.options })
	};
}
