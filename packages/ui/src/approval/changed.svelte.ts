// What an open request did to the rows it holds, handed to whatever draws them (a field, a cell, a line): each shows
// its own change where the value stands. Also what those rows are told by: the relations they changed, labelled in one
// read, and the lines a record owns.
import { getContext, setContext, untrack } from 'svelte';
import type { Attachment } from 'svelte/attachments';
import { SvelteMap } from 'svelte/reactivity';
import type { ApprovalView, UiContext } from '../client/contract.js';
import { fuselage_of } from '../client/context.js';
import type { Former } from '../kinds/show.svelte';
import type { Row, Values } from '../model/types.js';
import type { FieldChange } from '../record/history.js';
import { recordText } from '../kinds/record-text.js';
import { label_read, type Ref } from '../relations/read-light.js';

export type Held = ApprovalView['records'][number];
/** A changed field's value as the record it links to, when it links to one the viewer reads. */
export type ChangedRef = (model: string, field: string, value: unknown) => Ref | undefined;

export function changed_refs(
	ctx: () => UiContext,
	rows: () => readonly { readonly model: string; readonly changes?: readonly FieldChange[] }[]
): ChangedRef {
	const fuselage = $derived(fuselage_of(ctx()));
	const catalog = $derived(ctx().ui.kinds.catalog);
	const targetOf = (model: string, field: string) => {
		const targets = catalog?.[model]?.relations?.[field]?.targets ?? [];
		return targets.length === 1 ? targets[0] : undefined;
	};
	const linked = $derived.by(() => {
		const ids = new Map<string, Set<string>>();
		for (const r of rows())
			for (const c of r.changes ?? []) {
				const target = targetOf(r.model, c.field);
				if (target === undefined) continue;
				const set = ids.get(target) ?? new Set<string>();
				for (const value of [c.before, c.after]) if (typeof value === 'string') set.add(value);
				ids.set(target, set);
			}
		return [...ids].filter(([, set]) => set.size > 0);
	});
	const labels = $derived(
		linked.length === 0
			? null
			: fuselage.query(
					Object.fromEntries(
						linked.flatMap(([target, ids]) =>
							Object.entries(
								label_read(catalog, target, { where: { id: { in: [...ids] } }, limit: ids.size })
							)
						)
					)
				)
	);
	return (model, field, value) => {
		const target = targetOf(model, field);
		if (target === undefined || typeof value !== 'string') return undefined;
		const hit = labels?.current?.[target]?.rows.find((row) => row.id === value);
		return hit === undefined
			? undefined
			: { of: target, text: recordText(catalog?.[target], hit) || value };
	};
}

/**
 * The rows of a record's owned models a request holds, as they now stand: a line's change is told under the line's
 * name, its money in the line's currency.
 */
export function held_lines(
	ctx: () => UiContext,
	rows: () => readonly Held[]
): (row: Held) => Values | undefined {
	const fuselage = $derived(fuselage_of(ctx()));
	const catalog = $derived(ctx().ui.kinds.catalog);
	const read = $derived.by(() => {
		const models = [...new Set(rows().map((row) => row.model))];
		return models.length === 0
			? null
			: fuselage.query(
					Object.fromEntries(
						models.flatMap((model) => {
							const ids = rows().flatMap((row) => (row.model === model ? [row.id] : []));
							const fields = Object.entries(catalog?.[model]?.fields ?? {}).flatMap(
								([field, kind]) => (kind.hidden === true ? [] : [field])
							);
							return Object.entries(
								label_read(catalog, model, {
									where: { id: { in: ids } },
									fields,
									limit: ids.length
								})
							);
						})
					)
				);
	});
	return (row) => read?.current?.[row.model]?.rows.find((line) => line.id === row.id);
}

const HELD = Symbol.for('norbital.ui.approval.changes');
const keyOf = (model: string, id: string, field = '') => `${model}/${id}/${field}`;

/** The rows an open request holds, for the controls beneath that draw them. */
export class HeldChanges {
	/** The rows it holds, less what the models hide from every screen. */
	readonly rows: readonly Held[];
	/** Names a changed relation's target. */
	readonly ref: ChangedRef;
	/** Opens what the request changed, field by field, where there is such a place. */
	readonly open: (() => void) | undefined;
	readonly #byRow: ReadonlyMap<string, Held>;
	readonly #gone: readonly { readonly model: string; readonly row: Row }[];
	/** How many controls on the page draw each change now. */
	readonly #drawn = new SvelteMap<string, number>();
	constructor(ctx: () => UiContext, rows: () => readonly Held[], open?: () => void) {
		this.rows = $derived.by(() => {
			const catalog = ctx().ui.kinds.catalog;
			return rows().flatMap((row): Held[] => {
				const changes = row.changes?.filter(
					({ field }) => catalog?.[row.model]?.fields[field]?.hidden !== true
				);
				if (row.op === 'update' && !changes?.length) return [];
				return [changes === undefined ? row : { ...row, changes }];
			});
		});
		this.ref = changed_refs(ctx, () => this.rows);
		this.open = open;
		this.#byRow = $derived(new Map(this.rows.map((row) => [keyOf(row.model, row.id), row])));
		this.#gone = $derived(
			this.rows.flatMap(({ model, id, op, changes }) =>
				op !== 'delete' || changes === undefined
					? []
					: [
							{
								model,
								row: {
									id,
									...Object.fromEntries(changes.map(({ field, before }) => [field, before])),
									$refs: Object.fromEntries(
										changes.flatMap(({ field, before }) => {
											const ref = this.ref(model, field, before);
											return ref === undefined ? [] : [[field, ref]];
										})
									)
								}
							}
						]
			)
		);
	}

	/** The rows of a model the request has already taken out, as they were. */
	gone(model: string): readonly Row[] {
		return this.#gone.flatMap((gone) => (gone.model === model ? [gone.row] : []));
	}

	/** How many changes to the rows asked about nothing on the page draws: whoever decides is told of them. */
	undrawn(whose: (row: Held) => boolean): number {
		return this.rows
			.filter(whose)
			.flatMap((row) =>
				row.op === 'update'
					? (row.changes ?? []).map(({ field }) => keyOf(row.model, row.id, field))
					: [keyOf(row.model, row.id)]
			)
			.filter((key) => !this.#drawn.has(key)).length;
	}

	/** What the request did to a row; `undefined` for one it does not hold. */
	op(model: string, id: string): Held['op'] | undefined {
		return this.#byRow.get(keyOf(model, id))?.op;
	}

	/** What a field held before the request changed it, in the row as it was. */
	was(model: string, id: string, field: string, row: Values): Former | undefined {
		const held = this.#byRow.get(keyOf(model, id));
		const changes = held?.op === 'update' ? held.changes : undefined;
		const change = changes?.find((c) => c.field === field);
		return changes === undefined || change === undefined
			? undefined
			: {
					value: change.before,
					row: { ...row, ...Object.fromEntries(changes.map((c) => [c.field, c.before])) }
				};
	}

	/** On the element that draws a row's change, or one of its fields': counts it as told while it is there. */
	draws(model: string, id: string, field?: string): Attachment {
		const key = keyOf(model, id, field);
		const count = (by: number) =>
			untrack(() => {
				const next = (this.#drawn.get(key) ?? 0) + by;
				if (next === 0) this.#drawn.delete(key);
				else this.#drawn.set(key, next);
			});
		return () => {
			count(1);
			return () => count(-1);
		};
	}
}
export const provide_held_changes = (held: HeldChanges): HeldChanges => setContext(HELD, held);
/** The open request around the caller, when a record or a list of held rows provides one. */
export const use_held_changes = () => getContext<HeldChanges | undefined>(HELD);
