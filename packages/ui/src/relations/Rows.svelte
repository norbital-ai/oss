<!--
@component
An editable list of child rows inside a parent's form: add, edit and remove rows, reported as the relation operations of the parent's one act.
-->
<script lang="ts" module>
	import { equal_json } from '@norbital-ai/store/kind';
	import type { UiContext } from '../client/contract.js';
	import type { Row, Values } from '../model/types.js';
	import type { Col } from '../table/Table.svelte';

	export type RowsOps = {
		create?: Values[];
		update?: { target: string; set: Values }[];
		delete?: string[];
	};

	export function rowsOps(
		loaded: readonly Row[],
		current: readonly Values[],
		removed: readonly string[]
	): RowsOps {
		const byId = new Map(loaded.map((r) => [r.id, r]));
		const create: Values[] = [],
			update: { target: string; set: Values }[] = [];
		for (const r of current) {
			const was = typeof r['id'] === 'string' ? byId.get(r['id']) : undefined;
			if (was === undefined) {
				const { id: _, ...values } = r;
				create.push(values);
				continue;
			}
			const set = Object.fromEntries(
				Object.entries(r).filter(([k, v]) => k !== 'id' && !equal_json(v, was[k] ?? null))
			);
			if (Object.keys(set).length > 0) update.push({ target: was.id, set });
		}
		const del = removed.filter((id) => byId.has(id));
		return {
			...(create.length ? { create } : {}),
			...(update.length ? { update } : {}),
			...(del.length ? { delete: del } : {})
		};
	}

	/** The props of `Rows`. */
	type RowsProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The child rows as loaded (empty on create). */
		rows: readonly Row[];
		/** The child rows' editable columns. */
		columns: readonly Col[];
		/** A new child row's initial values. */
		add: () => Row;
		/** The fewest rows: a row is removable only above it (default 0). */
		min?: number;
		/** The most rows: a row is addable only below it (default unbounded). */
		max?: number;
		/** Each edit: the explicit relation ops for the parent's one act, and the rows as shown. */
		on_change: (ops: RowsOps, current: readonly Row[]) => void;
	};
</script>

<script lang="ts">
	// A child relation edited inside its parent's form and sent in the same act (AM-10) as explicit `create`, `update`
	// and `delete` entries recorded from the viewer's own actions, never deletes by omission (model-write-contract).
	import { watch } from '../behaviors/index.js';
	import Table from '../table/Table.svelte';

	let { ctx, rows, columns, add, min = 0, max = Infinity, on_change }: RowsProps = $props();
	let current = $state<readonly Row[]>([]);
	let removed = $state<string[]>([]);
	watch.pre(() => rows, (rows) => {
		current = rows;
		removed = [];
	});
	function change(next: Row[]) {
		if (next.length < min || next.length > max) return;
		const kept = new Set(next.map((r) => r['id']));
		removed = [
			...removed,
			...current.filter((r) => typeof r['id'] === 'string' && !kept.has(r['id'])).map((r) => r.id)
		];
		current = next;
		on_change(rowsOps(rows, next, removed), next);
	}
	const editable = $derived(
		columns.map((c) =>
			typeof c === 'string' ? { field: c, edit: true as const } : { ...c, edit: true as const }
		)
	);
</script>

<Table {ctx}
	of={current}
	columns={editable}
	on_change={change}
	add={current.length < max ? add : undefined}
	remove={current.length > min}
	toolbar={{ search: false, filter: false, export: false }}
/>
