// A write someone else proposes, as a record's form reads it, and the row its form writes back. Pure, as `draft.ts` is.
import { Option, Schema } from 'effect';
import { equal_json } from '@norbital-ai/store/kind';
import type { ChildInput, ModelExposure } from '../kinds/context.js';
import { initial, required, type Value } from '../kinds/kind.js';
import type { ChildOperation } from './child-operations.js';
import type { FormState } from './form-state.svelte.js';
import { changed, formSpec, type FormSpec, type Row } from './draft.js';

/** A proposed row: its own values, and what it does to each relation the form edits with it. */
export type Proposal = {
	readonly values: Row;
	readonly children: Readonly<Record<string, readonly ChildOperation[]>>;
};

/**
 * A proposal as a record's shell is handed it: the form opens on the proposed values, and the representation beneath
 * needs no word of it. `on_form` gives the host the form once the record is read, to ask it for the row to send.
 */
export type ProposalHost = Proposal & { readonly on_form: (form: FormState) => void };

/** Target for a structured local browser draft (multiple creates + per-record edits). */
export type LocalDraftTarget = {
	readonly actor: string;
	readonly model: string;
	readonly kind: 'create' | 'update';
	readonly id: string;
	readonly prefill: Row;
	/** Called when an unsaved create form allocates its persistent draft id on first real edit. */
	readonly on_id?: (id: string) => void;
};

/** What a form is for: a draft of the person's own, which it saves, or a proposal, which its host sends once approved. */
export type FormPurpose =
	| {
			readonly kind: 'save';
			/** Where the unsaved draft waits in this browser; none keeps no draft. */
			readonly draft?: string | undefined;
			/** Structured local draft slot enabling auto-saved multi-create and per-record edit drafts. */
			readonly local?: LocalDraftTarget | undefined;
	  }
	| ({ readonly kind: 'proposal' } & Proposal);

const Values = Schema.Record(Schema.String, Schema.Json);
const Target = Schema.Struct({
	id: Schema.String,
	revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
});
const rowsOf = <A>(row: Schema.Decoder<A>) => Schema.optionalKey(Schema.Array(row));
const listed = Schema.decodeUnknownOption(Schema.Array(Schema.Union([Target, Values])));
const acted = Schema.decodeUnknownOption(
	Schema.Struct({
		create: rowsOf(Values),
		update: rowsOf(Schema.Struct({ target: Target, set: Values })),
		delete: rowsOf(Target),
		link: rowsOf(Target),
		unlink: rowsOf(Target)
	}),
	{ onExcessProperty: 'error' }
);
const isTarget = Schema.is(Target);

/** A new parent's children: rows to make, and existing ones (by `id`) to link. */
const listOperations = (rows: Value): readonly ChildOperation[] | null =>
	Option.match(listed(rows), {
		onNone: () => null,
		onSome: (all) =>
			// a link needs the revision it was read at, which its operation carries
			all.some((row) => 'id' in row && !isTarget(row))
				? null
				: all.map((row) =>
						isTarget(row)
							? { action: 'link', id: row.id, revision: row.revision }
							: { action: 'create', values: row }
					)
	});

/** A stored parent's children: explicit actions. */
const actionOperations = (actions: Value): readonly ChildOperation[] | null =>
	Option.match(acted(actions), {
		onNone: () => null,
		onSome: ({ create = [], update = [], delete: deleted = [], link = [], unlink = [] }) => [
			...link.map(({ id, revision }) => ({ action: 'link' as const, id, revision })),
			...create.map((values) => ({ action: 'create' as const, values })),
			...update.map(({ target, set }) => ({ action: 'update' as const, ...target, set })),
			...deleted.map(({ id, revision }) => ({ action: 'delete' as const, id, revision })),
			...unlink.map(({ id, revision }) => ({ action: 'unlink' as const, id, revision }))
		]
	});

const offers = (contract: ChildInput, operations: readonly ChildOperation[]) =>
	operations.every(({ action }) => contract[action] !== undefined);

/**
 * A proposed create row or update `set` as the form `spec` describes reads it; `null` when that form cannot show it: a
 * child row without the revision it was read at, or a child action the form does not offer.
 */
function readProposal(spec: FormSpec, row: Row): Proposal | null {
	const creating = spec.target.of === 'model' && spec.target.mode === 'create';
	const children: Record<string, readonly ChildOperation[]> = {};
	for (const [relation, contract] of Object.entries(spec.children ?? {})) {
		const given = row[relation];
		if (given === undefined) continue;
		const operations = creating ? listOperations(given) : actionOperations(given);
		if (operations === null || !offers(contract, operations)) return null;
		children[relation] = operations;
	}
	return {
		values: Object.fromEntries(Object.entries(row).filter(([name]) => !(name in children))),
		children
	};
}

/** A proposal's own values by whether the form has a field for them: those it lacks are written as they were given. */
export function split(spec: FormSpec, values: Row): { readonly own: Row; readonly beyond: Row } {
	const editable = new Set(spec.fields.flatMap((field) => (field.readonly ? [] : [field.name])));
	const entries = Object.entries(values);
	return {
		own: Object.fromEntries(entries.filter(([name]) => editable.has(name))),
		beyond: Object.fromEntries(entries.filter(([name]) => !editable.has(name)))
	};
}

const same = (a: Value | undefined, b: Value | undefined) => equal_json(a ?? null, b ?? null);

/**
 * What a proposal's form writes of its own fields: every value it shows. A create leaves out what the proposal did not
 * name and the host fills alike (nothing, or the field's default), and sends a cleared field as `null`; an update keeps
 * what differs from the stored row and what the proposal itself sets.
 */
export function proposedValues(
	spec: FormSpec,
	base: Row,
	draft: Row,
	own: Row
): Record<string, Value> {
	const kinds = new Map(spec.fields.map(({ name, kind }) => [name, kind]));
	if (spec.target.of === 'model' && spec.target.mode === 'update') {
		const differs = changed(base, draft);
		return Object.fromEntries(
			Object.entries(draft).filter(
				([name, value]) =>
					kinds.has(name) && (name in differs || (name in own && same(own[name], value)))
			)
		);
	}
	return Object.fromEntries(
		Object.entries(draft).filter(([name, value]) => {
			const kind = kinds.get(name);
			if (kind === undefined) return value !== null;
			return name in own || !same(value, initial(kind)) || (value !== null && required(kind));
		})
	);
}

/** A single create or update of one record that its own form can show. */
export type ProposedRecord = Proposal & { readonly model: string } & (
		{ readonly mode: 'create' } | { readonly mode: 'edit'; readonly id: string }
	);

const updated = Schema.decodeUnknownOption(
	Schema.Struct({
		target: Schema.Struct({ id: Schema.String, revision: Schema.optionalKey(Schema.Number) }),
		set: Values
	}),
	{ onExcessProperty: 'error' }
);
const created = Schema.decodeUnknownOption(Values);

/**
 * The one row a generated write gives (`'orders.create'`, `'orders.update'`) as the record's form shows it; `null` for
 * any other write, and for a row that form cannot show.
 */
export function record_proposal(
	catalog: Readonly<Record<string, ModelExposure>> | undefined,
	callable: string,
	rows: Value
): ProposedRecord | null {
	const dot = callable.lastIndexOf('.'),
		model = callable.slice(0, dot),
		verb = callable.slice(dot + 1),
		exposure = catalog?.[model];
	if (!Array.isArray(rows) || rows.length !== 1 || exposure === undefined) return null;
	const read = (mode: 'create' | 'update', row: Row): Proposal | null => {
		const spec = formSpec(model, exposure, mode);
		return spec === null || spec.readonly === true ? null : readProposal(spec, row);
	};
	if (verb === 'create') {
		const row = Option.getOrNull(created(rows[0])),
			proposal = row === null ? null : read('create', row);
		return proposal === null ? null : { ...proposal, model, mode: 'create' };
	}
	if (verb !== 'update') return null;
	const row = Option.getOrNull(updated(rows[0])),
		proposal = row === null ? null : read('update', row.set);
	return row === null || proposal === null
		? null
		: { ...proposal, model, mode: 'edit', id: row.target.id };
}
