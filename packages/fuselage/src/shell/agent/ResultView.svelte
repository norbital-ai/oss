<!--
	Dynamic, flat, zero-card-in-card renderer for `run_js` return values.
	Inspects the returned JSON shape and picks the cleanest native layout:
	- scalar -> compact inline mono value
	- array of records -> flat borderless table
	- record combining stats/totals + record array(s) -> inline KPI stat strip + flat table(s)
	- flat key-value record -> compact hairline key/value grid
	- deeply nested fallback -> clean monospace JSON
-->
<script lang="ts">
	type Obj = Readonly<Record<string, unknown>>;

	let {
		value,
		raw = false,
		t = (key: string) => key
	}: { value: unknown; raw?: boolean; t?: (key: string) => string } = $props();

	const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
	const isScalar = (v: unknown): boolean =>
		v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
	const isRowList = (v: unknown): v is readonly Obj[] =>
		Array.isArray(v) && v.length > 0 && v.every(isObj);
	const isScalarList = (v: unknown): v is readonly unknown[] =>
		Array.isArray(v) && v.every(isScalar);

	const humanize = (key: string): string =>
		key
			.replace(/^_+/, '')
			.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
			.replace(/[_-]+/g, ' ')
			.replace(/\b\w/g, (c) => c.toUpperCase());

	const fmtCell = (v: unknown): string => {
		if (v === null || v === undefined) return '—';
		if (typeof v === 'boolean') return v ? 'true' : 'false';
		if (typeof v === 'number') return Number.isInteger(v) ? String(v) : Number(v.toFixed(2)).toString();
		if (typeof v === 'string') return v;
		if (Array.isArray(v)) {
			if (v.length === 0) return '[]';
			if (v.every(isScalar)) return v.map((x) => fmtCell(x)).join(', ');
			return t('{count} items').replace('{count}', String(v.length));
		}
		const text = JSON.stringify(v);
		return text.length > 80 ? `${text.slice(0, 77)}…` : text;
	};

	const isNumeric = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);

	const columnsOf = (rows: readonly Obj[]): readonly string[] => {
		const seen = new Set<string>();
		for (const row of rows.slice(0, 50)) {
			for (const k of Object.keys(row)) seen.add(k);
		}
		return [...seen];
	};

	type StatItem = { readonly label: string; readonly value: string; readonly numeric: boolean };
	type TableSection = { readonly label: string; readonly columns: readonly string[]; readonly rows: readonly Obj[] };

	type ViewModel =
		| { readonly kind: 'scalar'; readonly text: string }
		| { readonly kind: 'table'; readonly columns: readonly string[]; readonly rows: readonly Obj[] }
		| {
				readonly kind: 'composed';
				readonly stats: readonly StatItem[];
				readonly tables: readonly TableSection[];
				readonly notes: readonly StatItem[];
		  }
		| { readonly kind: 'kv'; readonly items: readonly StatItem[] }
		| { readonly kind: 'json'; readonly text: string };

	const model = $derived.by((): ViewModel => {
		if (raw) {
			return { kind: 'json', text: JSON.stringify(value, null, 2) ?? String(value) };
		}
		if (isScalar(value)) {
			return { kind: 'scalar', text: fmtCell(value) };
		}
		if (Array.isArray(value)) {
			const items: readonly unknown[] = value;
			if (items.length === 0) return { kind: 'scalar', text: '[]' };
			if (items.every(isObj)) {
				const rows = items.filter(isObj);
				return { kind: 'table', columns: columnsOf(rows), rows };
			}
			if (items.every(isScalar)) {
				return { kind: 'scalar', text: items.map((x) => fmtCell(x)).join(', ') };
			}
			return { kind: 'json', text: JSON.stringify(items, null, 2) };
		}
		if (isObj(value)) {
			const entries = Object.entries(value);
			if (entries.length === 0) return { kind: 'scalar', text: '{}' };

			const stats: StatItem[] = [];
			const tables: TableSection[] = [];
			const notes: StatItem[] = [];
			let complex = false;

			const flattenObj = (prefix: string, obj: Obj, depth: number): boolean => {
				const sub = Object.entries(obj);
				if (sub.length === 0) return true;
				if (sub.every(([, sv]) => isScalar(sv))) {
					for (const [sk, sv] of sub) {
						const label = prefix ? `${prefix} · ${humanize(sk)}` : humanize(sk);
						const s = fmtCell(sv);
						if (isNumeric(sv) || s.length <= 28) {
							stats.push({ label, value: s, numeric: isNumeric(sv) });
						} else {
							notes.push({ label, value: s, numeric: false });
						}
					}
					return true;
				}
				if (depth < 2) {
					for (const [sk, sv] of sub) {
						const label = prefix ? `${prefix} · ${humanize(sk)}` : humanize(sk);
						if (isScalar(sv)) {
							const s = fmtCell(sv);
							if (isNumeric(sv) || s.length <= 28) {
								stats.push({ label, value: s, numeric: isNumeric(sv) });
							} else {
								notes.push({ label, value: s, numeric: false });
							}
						} else if (isRowList(sv)) {
							tables.push({ label, columns: columnsOf(sv), rows: sv });
						} else if (isScalarList(sv)) {
							notes.push({
								label,
								value: sv.length === 0 ? '[]' : sv.map((x) => fmtCell(x)).join(', '),
								numeric: false
							});
						} else if (isObj(sv)) {
							flattenObj(label, sv, depth + 1);
						} else {
							notes.push({ label, value: fmtCell(sv), numeric: false });
						}
					}
					return true;
				}
				notes.push({ label: prefix || t('Value'), value: fmtCell(obj), numeric: false });
				return false;
			};

			for (const [key, val] of entries) {
				if (isScalar(val)) {
					const s = fmtCell(val);
					if (isNumeric(val) || s.length <= 28) {
						stats.push({ label: humanize(key), value: s, numeric: isNumeric(val) });
					} else {
						notes.push({ label: humanize(key), value: s, numeric: false });
					}
				} else if (isRowList(val)) {
					tables.push({ label: humanize(key), columns: columnsOf(val), rows: val });
				} else if (isScalarList(val)) {
					notes.push({
						label: humanize(key),
						value: val.length === 0 ? '[]' : val.map((x) => fmtCell(x)).join(', '),
						numeric: false
					});
				} else if (isObj(val)) {
					const prefix = key === 'totals' || key === 'summary' ? '' : humanize(key);
					flattenObj(prefix, val, 0);
				} else {
					complex = true;
				}
			}

			if (complex && tables.length === 0 && stats.length === 0) {
				return { kind: 'json', text: JSON.stringify(value, null, 2) };
			}
			if (tables.length > 0) {
				return { kind: 'composed', stats, tables, notes };
			}
			return { kind: 'kv', items: [...stats, ...notes] };
		}
		return { kind: 'json', text: JSON.stringify(value, null, 2) ?? String(value) };
	});
</script>

{#snippet flatTable(columns: readonly string[], rows: readonly Obj[])}
	<div class="max-h-60 overflow-auto" data-result-table>
		<table class="w-full border-collapse text-left text-micro">
			<thead>
				<tr class="border-b border-border/60 text-muted-foreground">
					{#each columns as col (col)}
						{@const allNum = rows.slice(0, 20).every((r) => r[col] == null || isNumeric(r[col]))}
						<th
							class="max-w-40 truncate py-1 pr-3 font-medium whitespace-nowrap first:pl-0 last:pr-0 {allNum
								? 'text-right'
								: ''}"
							title={humanize(col)}
						>
							{humanize(col)}
						</th>
					{/each}
				</tr>
			</thead>
			<tbody class="divide-y divide-border/35">
				{#each rows.slice(0, 100) as row, rowIdx (rowIdx)}
					<tr>
						{#each columns as col, colIdx (col)}
							{@const cell = row[col]}
							{@const num = isNumeric(cell)}
							<td
								class="max-w-56 truncate py-1 pr-3 first:pl-0 last:pr-0 {colIdx === 0
									? 'font-medium text-foreground'
									: 'text-foreground/90'} {num ? 'text-right font-mono tabular-nums' : ''}"
								title={fmtCell(cell)}
							>
								{fmtCell(cell)}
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

<div class="min-w-0 max-w-full text-micro" data-result-view={model.kind}>
	{#if model.kind === 'scalar'}
		<p class="min-w-0 break-words [overflow-wrap:anywhere] font-mono text-foreground/90">{model.text}</p>
	{:else if model.kind === 'table'}
		{@render flatTable(model.columns, model.rows)}
	{:else if model.kind === 'composed'}
		<div class="grid min-w-0 gap-2">
			{#if model.stats.length > 0}
				<dl class="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-b border-border/40 pb-1.5" data-result-stats>
					{#each model.stats as stat, i (i)}
						<div class="flex min-w-0 max-w-full items-baseline gap-1.5">
							<dt class="min-w-0 truncate text-muted-foreground" title={stat.label}>{stat.label}</dt>
							<dd
								class="min-w-0 truncate font-medium text-foreground {stat.numeric ? 'font-mono tabular-nums' : ''}"
								title={stat.value}
							>
								{stat.value}
							</dd>
						</div>
					{/each}
				</dl>
			{/if}
			{#each model.tables as section, idx (idx)}
				<div class="grid min-w-0 gap-1">
					{#if model.tables.length > 1}
						<p class="truncate text-tiny font-medium tracking-wide text-muted-foreground uppercase" title={section.label}>
							{section.label}
							<span class="ml-1 font-mono tabular-nums opacity-70">{section.rows.length}</span>
						</p>
					{/if}
					{@render flatTable(section.columns, section.rows)}
				</div>
			{/each}
			{#if model.notes.length > 0}
				<dl class="grid grid-cols-[minmax(0,min(10rem,40%))_minmax(0,1fr)] gap-x-3 gap-y-0.5 pt-0.5 text-micro">
					{#each model.notes as note, i (i)}
						<dt class="min-w-0 truncate text-muted-foreground" title={note.label}>{note.label}</dt>
						<dd class="min-w-0 break-words [overflow-wrap:anywhere] text-foreground/90">{note.value}</dd>
					{/each}
				</dl>
			{/if}
		</div>
	{:else if model.kind === 'kv'}
		<dl class="grid grid-cols-[minmax(0,min(10rem,40%))_minmax(0,1fr)] gap-x-3 gap-y-1 py-0.5" data-result-kv>
			{#each model.items as item, i (i)}
				<dt class="min-w-0 truncate text-muted-foreground" title={item.label}>{item.label}</dt>
				<dd
					class="min-w-0 break-words [overflow-wrap:anywhere] text-foreground {item.numeric
						? 'font-mono tabular-nums'
						: ''}"
				>
					{item.value}
				</dd>
			{/each}
		</dl>
	{:else}
		<pre class="max-h-60 max-w-full overflow-auto font-mono text-micro text-foreground/90" data-result-json>{model.text}</pre>
	{/if}
</div>
