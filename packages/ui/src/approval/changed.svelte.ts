// What a request's held rows are told by: the relations they changed, labelled in one read, and the rows a record owns.
import type { ApprovalView, UiContext } from '../client/contract.js';
import { fuselage_of } from '../client/context.js';
import type { Values } from '../model/types.js';
import { recordText } from '../kinds/record-text.js';
import { label_read, type Ref } from '../relations/read-light.js';

type Held = ApprovalView['records'][number];
/** A changed field's value as the record it links to, when it links to one the viewer reads. */
export type ChangedRef = (model: string, field: string, value: unknown) => Ref | undefined;

export function changed_refs(ctx: () => UiContext, rows: () => readonly Held[]): ChangedRef {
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
							Object.entries(label_read(catalog, target, { where: { id: { in: [...ids] } }, limit: ids.size }))
						)
					)
				)
	);
	return (model, field, value) => {
		const target = targetOf(model, field);
		if (target === undefined || typeof value !== 'string') return undefined;
		const hit = labels?.current?.[target]?.rows.find((row) => row.id === value);
		return hit === undefined ? undefined : { of: target, text: recordText(catalog?.[target], hit) || value };
	};
}

/**
 * The rows of a record's owned models a request holds, as they now stand: a line's change is told under the line's
 * name, its money in the line's currency.
 */
export function held_lines(ctx: () => UiContext, rows: () => readonly Held[]): (row: Held) => Values | undefined {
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
							const fields = Object.entries(catalog?.[model]?.fields ?? {}).flatMap(([field, kind]) =>
								kind.hidden === true ? [] : [field]
							);
							return Object.entries(
								label_read(catalog, model, { where: { id: { in: ids } }, fields, limit: ids.length })
							);
						})
					)
				);
	});
	return (row) => read?.current?.[row.model]?.rows.find((line) => line.id === row.id);
}
