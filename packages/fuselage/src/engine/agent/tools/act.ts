// The writes an agent makes as the caller: `act`, one atomic map of generated writes, and `decide`, an approval's verdict.
import { Effect, Result, Schema } from 'effect';
import { FacilityFailure } from '@norbital-ai/host-api';
import { UUID_PATTERN } from '@norbital-ai/store/kind';
import type { Json } from '../../../decl/values.ts';
import { exposed } from '../../access/authority.ts';
import { decode_acts } from '../../callables/parse.ts';
import type { Outcome } from '../../contracts.ts';
import { unwritableFile } from '../../decision.ts';
import { layered, layers, type EngineManifest } from '../../manifest.ts';
import type { ActsRequest } from '../../services.ts';
import { given, isList, isObj } from '../json.ts';
import { memberId, throughAgent, type Consent } from './consent.ts';
import { actTool, decideTool } from './definitions.ts';
import { canRead, inputOfFile, sourceFile } from './files.ts';
import {
	before,
	err,
	type Handling,
	type InputOf,
	ok,
	outputLayers,
	readOutputs,
	receipt,
	relationsBelow,
	requestId,
	sweeping
} from './helpers.ts';
import { labelledBy, labelOf } from './labels.ts';
import { readStored, type StoredReadBack } from './read.ts';
import { APPROVE, type AddTool, type Spec, type ToolContext } from './types.ts';

type Acts = ActsRequest['acts'];
type Records = Extract<Outcome, { readonly kind: 'committed' }>['records'];
type Stored = typeof StoredReadBack.Type;

/** A read-back of more rows than this shows only the columns the act wrote. */
const WHOLE_ROWS = 5;

/** The verbs whose rows may name files. */
const FILED: ReadonlySet<string> = new Set(['create', 'update', 'import']);

/** Whether the caller may file `id` in the field `owner`: a file they read, or their own upload for that field. */
const canFile = Effect.fnUntraced(function* (x: ToolContext, owner: string, id: string) {
	if (yield* canRead(x, id)) return true;
	const { manifest, db, read } = x.engine;
	const refused = yield* unwritableFile(
		{ manifest, db, read, authority: x.authority, bindings: x.bindings },
		[{ id, owner }]
	);
	return refused === undefined;
});

/** The file a field names by its id (or `{ id }`), as the row stores it. */
const fileRef = Effect.fn('AgentTool.fileRef')(function* (
	x: ToolContext,
	owner: string,
	named: Json
) {
	const id = isObj(named) ? named['id'] : named;
	if (typeof id !== 'string') return named;
	const file = yield* sourceFile(x, id);
	if (file === undefined || !(yield* canFile(x, owner, file.id)))
		return yield* FacilityFailure.invalid(`No file ${id} you can read.`);
	return { id: file.id, name: file.name, mime: file.mime, size: file.size };
});

/** `columns` with each of its file `fields` as the row stores it. */
const fileRow = Effect.fn('AgentTool.fileRow')(function* (
	x: ToolContext,
	model: string,
	fields: readonly string[],
	columns: Json
) {
	if (!isObj(columns)) return columns;
	const out: { [key: string]: Json } = { ...columns };
	for (const field of fields) {
		const value = columns[field];
		if (value === undefined) continue;
		const owner = `${model}.${field}`;
		out[field] = isList(value)
			? yield* Effect.forEach(value, (one) => fileRef(x, owner, one))
			: yield* fileRef(x, owner, value);
	}
	return out;
});

/** A row of a write with its files filed: an update's are in its `set`. */
const filedRow = Effect.fnUntraced(function* (
	x: ToolContext,
	model: string,
	fields: readonly string[],
	verb: string,
	row: Json
) {
	const filed = yield* fileRow(x, model, fields, row);
	if (verb !== 'update' || !isObj(filed) || !isObj(filed['set'])) return filed;
	return { ...filed, set: yield* fileRow(x, model, fields, filed['set']) };
});

/** `input` with each file field's id (or `{ id }`) replaced by what the row stores of that file. */
export const withFiles = Effect.fn('AgentTool.fileRefs')(function* (
	x: ToolContext,
	callable: string,
	input: Json
) {
	const dot = callable.lastIndexOf('.'),
		verb = callable.slice(dot + 1),
		model = callable.slice(0, dot),
		fields = x.engine.manifest.models[model]?.fields ?? {},
		files = Object.keys(fields).filter((field) => fields[field]?.kind === 'file');
	if (files.length === 0 || !FILED.has(verb)) return input;
	const whole = verb === 'import' && isObj(input) ? input : undefined,
		rows = whole === undefined ? input : whole['rows'];
	if (!isList(rows)) return input;
	const filed = yield* Effect.forEach(rows, (row) => filedRow(x, model, files, verb, row));
	return whole === undefined ? filed : { ...whole, rows: filed };
});

/** `callable`'s rows with `each` made of the columns every one of them writes. */
const withColumns = (
	callable: string,
	input: Json,
	each: (columns: { readonly [name: string]: Json }) => Json
): Json => {
	const verb = callable.slice(callable.lastIndexOf('.') + 1);
	if (verb === 'import')
		return isObj(input) && isList(input['rows'])
			? { ...input, rows: input['rows'].map((row) => (isObj(row) ? each(row) : row)) }
			: input;
	if (!isList(input) || !FILED.has(verb)) return input;
	return input.map((row) => {
		if (!isObj(row)) return row;
		return verb === 'create'
			? each(row)
			: { ...row, ...(isObj(row['set']) ? { set: each(row['set']) } : {}) };
	});
};
/**
 * `input` with each link to one of several models that names an id alone, `about: '<id>'`, as the row stores it, `{ model,
 * id }`: the one of those models that has this record, as the caller reads them.
 */
const withLinks = Effect.fn('AgentTool.links')(function* (
	x: ToolContext,
	callable: string,
	input: Json
) {
	const model = callable.slice(0, callable.lastIndexOf('.')),
		links = new Map(
			Object.entries(layered(x.engine.manifest).relationships).flatMap(([name, { to }]) =>
				typeof to !== 'string' && name.startsWith(`${model}.`)
					? [[name.slice(model.length + 1), to] as const]
					: []
			)
		),
		alone = new Map<string, Set<string>>();
	withColumns(callable, input, (columns) => {
		for (const [name, targets] of links) {
			const id = columns[name];
			if (typeof id === 'string' && UUID_PATTERN.test(id))
				for (const target of targets) alone.set(target, (alone.get(target) ?? new Set()).add(id));
		}
		return columns;
	});
	const asked = [...alone].filter(
		([target]) => readOutputs(x.engine.manifest, x.authority, target).length > 0
	);
	if (asked.length === 0) return input;
	const found = yield* readStored(
			x,
			Object.fromEntries(
				asked.map(([target, ids]): [string, Json] => {
					const [output = 'default'] = readOutputs(x.engine.manifest, x.authority, target);
					return [
						target,
						{ output, fields: ['id'], where: { id: { in: [...ids] } }, limit: ids.size }
					];
				})
			)
		),
		holder = new Map(
			Object.entries(found).flatMap(([target, { rows }]) =>
				rows.map(({ id }) => [id, target] as const)
			)
		);
	return withColumns(callable, input, (columns) =>
		Object.fromEntries(
			Object.entries(columns).map(([name, value]) => {
				const held = links.has(name) && typeof value === 'string' ? holder.get(value) : undefined;
				return [name, held === undefined ? value : { model: held, id: value }];
			})
		)
	);
});

/** What a member changes of their own `sys_user` row without it being workspace setup. */
const OWN_COLUMNS: ReadonlySet<string> = new Set(['name', 'preferences', 'time_zone']);
const changesMembers = (callable: string, input: Json, self: string | null) =>
	callable === 'sys_user.update' &&
	(!isList(input) ||
		input.some(
			(row) =>
				!isObj(row) ||
				!isObj(row['target']) ||
				row['target']['id'] !== self ||
				(isObj(row['set']) && Object.keys(row['set']).some((column) => !OWN_COLUMNS.has(column)))
		));

/** Why `callable` writes nothing with `input`: it is no write of this caller's, or it was given no rows. */
const unwritable = (
	acts: ReadonlyMap<string, Spec>,
	callable: string,
	input: Json
): string | undefined => {
	if (!acts.has(callable) || callable === APPROVE)
		return `You may not write '${callable}'. Read describe_workspace for your generated writes.`;
	return isList(input) && input.length === 0
		? `'${callable}' was given no rows: there is nothing to write.`
		: undefined;
};

const VERBS: ReadonlySet<string> = new Set(['create', 'update', 'delete', 'import']);
/**
 * The writes `callable: input` asks for: `{ orders: { create: […] } }` is `orders.create`, and a state a new row starts in
 * is where it stands without being told.
 */
const writesOf = (
	m: EngineManifest,
	acts: ReadonlyMap<string, Spec>,
	callable: string,
	input: Json
): readonly (readonly [string, Json])[] => {
	if (
		!acts.has(callable) &&
		!callable.includes('.') &&
		isObj(input) &&
		Object.keys(input).length > 0 &&
		Object.keys(input).every((verb) => VERBS.has(verb))
	)
		return Object.entries(input).flatMap(([verb, rows]) =>
			writesOf(m, acts, `${callable}.${verb}`, rows)
		);
	const [, model] = /^(\w+)\.create$/.exec(callable) ?? [],
		fields = model === undefined ? undefined : layered(m).models[model]?.fields;
	if (fields === undefined || !isList(input)) return [[callable, input]];
	const starts = (name: string, value: Json) => {
		const field = Object.hasOwn(fields, name) ? fields[name] : undefined;
		return field?.kind === 'state' && field.initial === value;
	};
	return [
		[
			callable,
			input.map((row) =>
				isObj(row)
					? Object.fromEntries(Object.entries(row).filter(([name, value]) => !starts(name, value)))
					: row
			)
		]
	];
};

const isDryRun = (callable: string, input: Json) =>
	callable.endsWith('.import') && isObj(input) && input['dry_run'] === true;

/** What a write map does that a person may have to confirm. */
const reachOf = (
	x: ToolContext,
	acts: ReadonlyMap<string, Spec>,
	list: readonly (readonly [callable: string, input: Json])[]
) => {
	const writes = list.filter(([callable, input]) => !isDryRun(callable, input)),
		self = memberId(x.authority);
	return {
		writes: writes.length > 0,
		sweeps: writes.length > 1 || writes.some(([callable, input]) => sweeping(callable, input)),
		setup: list.some(
			([callable, input]) =>
				acts.get(callable)?.confirm === true || changesMembers(callable, input, self)
		)
	};
};
type Reach = ReturnType<typeof reachOf>;

/** The refusal of a write that needs a person where none attends. */
const refusedReach = (consent: Consent, { sweeps, setup }: Reach) => {
	if (sweeps) return consent.refused('delete or write a batch');
	return setup && consent.attendance === 'system'
		? consent.refused("change the workspace's setup")
		: undefined;
};
const waitsForCard = ({ attendance }: Consent, { writes, setup }: Reach): boolean => {
	if (attendance === 'administrator') return writes;
	return attendance === 'person' && (writes || setup);
};

function* act(
	x: ToolContext,
	consent: Consent,
	acts: ReadonlyMap<string, Spec>,
	i: InputOf<typeof actTool>,
	callId: string
): Handling {
	if (i.acts !== undefined && i.input_file !== undefined)
		return err('Give acts or input_file, not both.');
	const asked = i.input_file === undefined ? (i.acts ?? {}) : yield* inputOfFile(x, i.input_file);
	if (!isObj(asked)) return err('The input file must contain an act map.');
	const list = Object.entries(asked).flatMap(([callable, input]) =>
		writesOf(x.engine.manifest, acts, callable, input)
	);
	if (list.length === 0) return err('An act needs a non-empty map of generated writes.');
	const filed: Record<string, Json> = {};
	for (const [callable, input] of list) {
		const reason = unwritable(acts, callable, input);
		if (reason !== undefined) return err(reason);
		filed[callable] = yield* withFiles(x, callable, yield* withLinks(x, callable, input));
	}
	const prepared = { acts: filed, ...given({ key: i.key }) },
		reach = reachOf(x, acts, list);
	const held =
		refusedReach(consent, reach) ??
		(waitsForCard(consent, reach) ? consent.card('act', prepared, { input: prepared }) : undefined);
	return held ?? ok(yield* commitActs(x, prepared, callId));
}

export function bindAct(
	x: ToolContext,
	add: AddTool,
	consent: Consent,
	acts: ReadonlyMap<string, Spec>
): void {
	add(actTool, (i, callId) => act(x, consent, acts, i, callId));
}

export function bindDecide(x: ToolContext, add: AddTool, consent: Consent): void {
	add(decideTool, function* (i) {
		const held = consent.ask('decide', i, 'decide an approval');
		if (held !== undefined) return held;
		return ok(
			yield* x.engine.approvals.decide({ ...i, authority: throughAgent(x), now: x.bindings.now })
		);
	});
}

const references = (m: EngineManifest, model: string) =>
	Object.entries(m.relationships).flatMap(([key, { to }]) =>
		key.startsWith(`${model}.`) ? [{ field: key.slice(model.length + 1), to }] : []
	);

/** A written row's columns: an update's `set`, else the row itself. */
const columnsOf = (row: Json): { readonly [column: string]: Json } => {
	if (!isObj(row)) return {};
	return isObj(row['set']) ? row['set'] : row;
};
/** The child rows a column holds; `undefined` for a column of the row itself. */
const childRows = (value: Json): readonly { readonly [column: string]: Json }[] | undefined =>
	isList(value) && value.every(isObj) ? value : undefined;

/** The rows of one act that writes any; a delete's are only named. */
const writtenRows = ({ verb, input }: Acts[number]): readonly Json[] => {
	const rows = verb === 'import' && isObj(input) ? input['rows'] : input;
	return verb !== 'delete' && isList(rows) ? rows : [];
};

/** What the acts gave `model`: how many rows, its own columns, and the columns of each relation written with it. */
const givenTo = (acts: Acts, model: string) => {
	const rows = acts.filter((one) => one.model === model).flatMap(writtenRows);
	const cells = rows
		.flatMap((row) => Object.entries(columnsOf(row)))
		.map(([column, value]) => ({ column, children: childRows(value) }));
	const written = Map.groupBy(
		cells.filter(({ children }) => children !== undefined),
		({ column }) => column
	);
	const childColumns = (relation: string) =>
		written
			.get(relation)
			?.flatMap(({ children = [] }) => children.flatMap((child) => Object.keys(child)));
	return {
		count: rows.length,
		own: cells
			.filter(({ column, children }) => children === undefined && column !== 'target')
			.map(({ column }) => column),
		childColumns
	};
};

/** The read that shows the rows written to `root`: at most 20, each with its written children and its references. */
const readBackOf = (x: ToolContext, acts: Acts, root: string, ids: readonly string[]): Json => {
	const m = x.engine.manifest,
		{ count, own, childColumns } = givenTo(acts, root),
		output = readOutputs(m, x.authority, root)[0] ?? 'default';
	const shown = (path: string, columns: readonly string[]) => {
		const model = layers(m)[root]?.[path] ?? root,
			readable = exposed(m, root, path, model, output);
		const wanted = new Set([...columns, ...references(m, model).map(({ field }) => field)]);
		return { fields: [...wanted].filter((field) => readable.includes(field)) };
	};
	const children = relationsBelow(Object.keys(outputLayers(m, root, output)), root).flatMap(
		(relation) => {
			const columns = childColumns(relation);
			return columns === undefined
				? []
				: [[relation, shown(`${root}.${relation}`, columns)] as const];
		}
	);
	return {
		where: { id: { in: ids.slice(0, 20) } },
		...(output === 'default' ? {} : { output }),
		...(own.length > 0 && count > WHOLE_ROWS ? shown(root, own) : {}),
		...Object.fromEntries(children)
	};
};

/** The written rows as the caller reads them. */
const readBack = (x: ToolContext, acts: Acts, records: Records) => {
	const m = x.engine.manifest;
	const written = Map.groupBy(
		records.filter(({ model }) => model in m.exposures),
		({ model }) => model
	);
	if (written.size === 0) return Effect.succeed<Stored>({});
	const request = Object.fromEntries(
		[...written].map(
			([root, rows]) =>
				[
					root,
					readBackOf(
						x,
						acts,
						root,
						rows.map(({ id }) => id)
					)
				] as const
		)
	);
	return readStored(x, request);
};

/** What the act did to a record a field names, by the revision it left the record at; none, it only linked it. */
const decisionOf = (revision: number | undefined) => {
	if (revision === undefined) return 'LINK';
	return revision === 1 ? 'CREATE' : 'UPDATE';
};

/** Each stored reference by row and field: the record it holds, and whether this act created, changed or only linked it. */
const fieldMapOf = (m: EngineManifest, stored: Stored, records: Records) => {
	const revisions = new Map(records.map(({ model, id, revision }) => [`${model}:${id}`, revision]));
	const link = (
		model: string,
		row: string,
		column: string,
		targetModel: string | readonly string[],
		value: string
	) => ({
		model,
		row,
		field: `${model}.${column}`,
		targetModel,
		value,
		decision: decisionOf(revisions.get(`${targetModel}:${value}`))
	});
	const links = Object.entries(stored).flatMap(([path, { rows }]) => {
		const root = before(path, '.'),
			model = layers(m)[root]?.[path] ?? root,
			held = references(m, model);
		return rows.flatMap((row) =>
			held.flatMap(({ field, to }) => {
				const value = row[field];
				return typeof value === 'string' ? [link(model, row.id, field, to, value)] : [];
			})
		);
	});
	return [...new Map(links.map((one) => [`${one.row}:${one.field}`, one])).values()];
};

/** The same links, each with what the record it points to is called: a wrong one shows in the answer to its write. */
const named = Effect.fn('AgentTool.namedLinks')(function* (
	x: ToolContext,
	links: ReturnType<typeof fieldMapOf>
) {
	const pointed = Map.groupBy(
		links.filter(({ targetModel }) => typeof targetModel === 'string'),
		({ targetModel }) => String(targetModel)
	);
	const asked = [...pointed].flatMap(([model, to]) => {
		const one = labelledBy(x.engine.manifest, x.authority, model);
		return one === undefined ? [] : [{ one, ids: [...new Set(to.map(({ value }) => value))] }];
	});
	if (asked.length === 0) return links;
	const rows = yield* readStored(
		x,
		Object.fromEntries(
			asked.map(({ one: { model, output, fields }, ids }) => [
				model,
				{ output, fields, where: { id: { in: ids } }, limit: ids.length }
			])
		)
	);
	const names = new Map(
		asked.flatMap(({ one }) =>
			(rows[one.model]?.rows ?? []).map((row) => [`${one.model}:${row.id}`, labelOf(one, row)])
		)
	);
	return links.map((link) => {
		const name = names.get(`${link.targetModel}:${link.value}`);
		return name === undefined ? link : { ...link, name };
	});
});

const QueuedRow = Schema.Struct({ id: Schema.String, automation: Schema.String });

const queuedRuns = (x: ToolContext, records: Records) =>
	records.length === 0
		? Effect.succeed<readonly (typeof QueuedRow.Type)[]>([])
		: x.engine.db.rows(QueuedRow, {
				text: `SELECT id, automation FROM sys_run
		WHERE state IN ('queued', 'running') AND cause = 'effect'
		AND input -> 'ids' ?| ARRAY(SELECT jsonb_array_elements_text($1::jsonb))`,
				params: [JSON.stringify(records.map(({ id }) => id))]
			});

type Lookup<A> = Result.Result<A, { readonly message: string }>;

const storedFacts = Effect.fnUntraced(function* (
	x: ToolContext,
	stored: Lookup<Stored>,
	records: Records
) {
	if (Result.isFailure(stored))
		return {
			read_back_error: `The write committed. Stored rows could not be read: ${stored.failure.message}`
		};
	const links = fieldMapOf(x.engine.manifest, stored.success, records),
		fieldMap = yield* named(x, links).pipe(
			Effect.tapCause(Effect.logWarning),
			Effect.orElseSucceed(() => links)
		);
	return { ...(fieldMap.length === 0 ? {} : { fieldMap }), stored: stored.success };
});
const queuedFacts = (queued: Lookup<readonly (typeof QueuedRow.Type)[]>) => {
	if (Result.isFailure(queued))
		return {
			runs_lookup_error: `The write committed. Queued runs could not be read: ${queued.failure.message}`
		};
	return queued.success.length === 0
		? {}
		: { runs: queued.success.map(({ id, automation }) => ({ run: id, automation })) };
};

/** Commits a write map as the caller; a committed answer adds the stored rows, their references and the runs it queued. */
export const commitActs = Effect.fn('AgentTool.commitActs')(function* (
	x: ToolContext,
	write: { readonly acts: Readonly<Record<string, Json>>; readonly key?: string },
	callId: string
) {
	const { calls, manifest } = x.engine;
	const { acts, outputs } = yield* decode_acts(manifest, write.acts);
	const { outcome } = yield* calls.acts({
		authority: throughAgent(x),
		bindings: x.bindings,
		invocationId: `${x.turn}:${callId}`,
		key: requestId(x, callId, write.key),
		issuedAt: x.bindings.now,
		name: 'act',
		from: 'Client',
		acts,
		outputs
	});
	receipt(x.receipts, outputs.length === 1 ? (outputs[0] ?? 'act') : 'act', outcome);
	if (outcome.kind !== 'committed') return outcome;
	const { records, unchanged } = outcome;
	// the write stands whatever these lookups come to
	const stored = yield* readBack(x, acts, records).pipe(
		Effect.tapCause(Effect.logWarning),
		Effect.result
	);
	const queued = yield* queuedRuns(x, records).pipe(
		Effect.tapCause(Effect.logWarning),
		Effect.result
	);
	const note = unchanged
		?.map(
			({ model, id }) =>
				`no change: ${model} ${id} already holds these values (a write callback may derive them)`
		)
		.join('; ');
	return {
		...outcome,
		...(yield* storedFacts(x, stored, records)),
		...queuedFacts(queued),
		...given({ note })
	};
});
