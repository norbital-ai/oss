<!--
	A value a script returned or a call was given, flat and without a card, in the layout its shape asks for: a line for a
	scalar, a table for records, figures above tables for totals with their records, pairs for a flat record, else JSON.
-->
<script lang="ts">
	import { isJsonObject } from '@norbital-ai/store';
	import type { Json } from '../../decl/values.ts';
	import { type JsonObject } from './json.ts';

	let {
		value,
		raw = false,
		t
	}: { value: Json; raw?: boolean; t: (key: string) => string } = $props();

	const isScalar = (v: Json) => v === null || typeof v !== 'object';
	const isRecords = (v: Json): v is readonly JsonObject[] =>
		Array.isArray(v) && v.length > 0 && v.every(isJsonObject);

	const labelOf = (key: string): string =>
		key
			.replace(/^_+/, '')
			.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
			.replace(/[_-]+/g, ' ')
			.replace(/\b\w/g, (c) => c.toUpperCase());
	const textOf = (v: Json | undefined): string => {
		if (v === null || v === undefined) return '—';
		if (typeof v === 'number') return String(Number.isInteger(v) ? v : Number(v.toFixed(2)));
		if (typeof v !== 'object') return String(v);
		if (Array.isArray(v) && v.length > 0)
			return v.every(isScalar)
				? v.map(textOf).join(', ')
				: t('{count} items').replace('{count}', String(v.length));
		const text = JSON.stringify(v);
		return text.length > 80 ? `${text.slice(0, 77)}…` : text;
	};

	type Pair = { readonly label: string; readonly value: string; readonly numeric: boolean };
	type Table = { readonly label: string; readonly rows: readonly JsonObject[] };
	type Model =
		| { readonly kind: 'scalar'; readonly text: string }
		| { readonly kind: 'json'; readonly text: string }
		| { readonly kind: 'table'; readonly rows: readonly JsonObject[] }
		| { readonly kind: 'kv'; readonly pairs: readonly Pair[] }
		| {
				readonly kind: 'composed';
				readonly stats: readonly Pair[];
				readonly tables: readonly Table[];
				readonly notes: readonly Pair[];
		  };

	/** The longest text that reads as a figure beside the others rather than as a line of its own. */
	const FIGURE = 28;
	const model = $derived.by((): Model => {
		const json: Model = { kind: 'json', text: JSON.stringify(value, null, 2) };
		if (raw) return json;
		if (isRecords(value)) return { kind: 'table', rows: value };
		if (Array.isArray(value) && !value.every(isScalar)) return json;
		if (!isJsonObject(value) || Object.keys(value).length === 0)
			return { kind: 'scalar', text: textOf(value) };

		const stats: Pair[] = [],
			tables: Table[] = [],
			notes: Pair[] = [];
		const add = (label: string, held: Json, depth: number): void => {
			if (isRecords(held)) tables.push({ label, rows: held });
			else if (isJsonObject(held) && (depth < 2 || Object.values(held).every(isScalar)))
				for (const [key, inner] of Object.entries(held))
					add(label === '' ? labelOf(key) : `${label} · ${labelOf(key)}`, inner, depth + 1);
			else {
				const text = textOf(held),
					numeric = typeof held === 'number';
				const figure = numeric || (isScalar(held) && text.length <= FIGURE);
				(figure ? stats : notes).push({ label, value: text, numeric });
			}
		};
		const irregular = (held: Json) =>
			Array.isArray(held) && !held.every(isScalar) && !isRecords(held);
		for (const [key, held] of Object.entries(value))
			if (!irregular(held)) add(key === 'totals' || key === 'summary' ? '' : labelOf(key), held, 0);
		if (tables.length > 0) return { kind: 'composed', stats, tables, notes };
		return stats.length === 0 && Object.values(value).some(irregular)
			? json
			: { kind: 'kv', pairs: [...stats, ...notes] };
	});
</script>

{#snippet table(rows: readonly JsonObject[])}
	{@const columns = [...new Set(rows.slice(0, 50).flatMap((row) => Object.keys(row)))]}
	<div class="max-h-60 overflow-auto" data-result-table>
		<table class="w-full border-collapse text-left text-micro">
			<thead>
				<tr class="border-b border-border/60 text-muted-foreground">
					{#each columns as column (column)}
						{@const numeric = rows
							.slice(0, 20)
							.every((row) => typeof (row[column] ?? 0) === 'number')}
						<th
							class="max-w-40 truncate py-1 pr-3 font-medium whitespace-nowrap first:pl-0 last:pr-0 {numeric
								? 'text-right'
								: ''}"
							title={labelOf(column)}
						>
							{labelOf(column)}
						</th>
					{/each}
				</tr>
			</thead>
			<tbody class="divide-y divide-border/35">
				{#each rows.slice(0, 100) as row, at (at)}
					<tr>
						{#each columns as column, place (column)}
							<td
								class="max-w-56 truncate py-1 pr-3 first:pl-0 last:pr-0 {place === 0
									? 'font-medium text-foreground'
									: 'text-foreground/90'} {typeof row[column] === 'number'
									? 'text-right font-mono tabular-nums'
									: ''}"
								title={textOf(row[column])}
							>
								{textOf(row[column])}
							</td>
						{/each}
					</tr>
				{/each}
			</tbody>
		</table>
		{#if rows.length > 100}
			<p class="pt-1 font-mono text-tiny text-muted-foreground">
				{t('+{count} more rows').replace('{count}', String(rows.length - 100))}
			</p>
		{/if}
	</div>
{/snippet}

{#snippet pairs(items: readonly Pair[], spacing: string)}
	<dl class="grid grid-cols-[minmax(0,min(10rem,40%))_minmax(0,1fr)] gap-x-3 {spacing}">
		{#each items as item, at (at)}
			<dt class="min-w-0 truncate text-muted-foreground" title={item.label}>{item.label}</dt>
			<dd
				class="min-w-0 break-words [overflow-wrap:anywhere] {item.numeric
					? 'font-mono tabular-nums'
					: ''}"
			>
				{item.value}
			</dd>
		{/each}
	</dl>
{/snippet}

<div class="min-w-0 max-w-full text-micro" data-result-view={model.kind}>
	{#if model.kind === 'scalar'}
		<p class="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-foreground/90">
			{model.text}
		</p>
	{:else if model.kind === 'json'}
		<pre
			class="max-h-60 max-w-full overflow-auto font-mono text-micro text-foreground/90"
			data-result-json>{model.text}</pre>
	{:else if model.kind === 'table'}
		{@render table(model.rows)}
	{:else if model.kind === 'kv'}
		{@render pairs(model.pairs, 'gap-y-1 py-0.5 text-foreground')}
	{:else}
		<div class="grid min-w-0 gap-2">
			{#if model.stats.length > 0}
				<dl
					class="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-border/40 pb-1.5"
					data-result-stats
				>
					{#each model.stats as stat, at (at)}
						<div class="flex min-w-0 max-w-full items-baseline gap-1.5">
							<dt class="min-w-0 truncate text-muted-foreground" title={stat.label}>
								{stat.label}
							</dt>
							<dd
								class="min-w-0 truncate font-medium text-foreground {stat.numeric
									? 'font-mono tabular-nums'
									: ''}"
								title={stat.value}
							>
								{stat.value}
							</dd>
						</div>
					{/each}
				</dl>
			{/if}
			{#each model.tables as { label, rows }, at (at)}
				<div class="grid min-w-0 gap-1">
					{#if model.tables.length > 1}
						<p
							class="truncate text-tiny font-medium tracking-wide text-muted-foreground uppercase"
							title={label}
						>
							{label}
							<span class="ml-1 font-mono tabular-nums opacity-70">{rows.length}</span>
						</p>
					{/if}
					{@render table(rows)}
				</div>
			{/each}
			{#if model.notes.length > 0}
				{@render pairs(model.notes, 'gap-y-0.5 pt-0.5 text-micro text-foreground/90')}
			{/if}
		</div>
	{/if}
</div>
