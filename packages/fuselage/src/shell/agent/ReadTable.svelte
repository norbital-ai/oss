<!--
	A `read` result as a table: one section per root, columns from the returned rows, structured cells
	open as the shared data renderer. The panel never prints a raw JSON read result.
-->
<script lang="ts" module>
	import { Schema } from 'effect';

	const decodeJson = Schema.decodeUnknownSync(Schema.Json);
</script>

<script lang="ts">
	import { StructuredData, type UiContext } from '@norbital-ai/ui';

	let {
		ctx,
		value,
		t,
		flat = false
	}: { ctx: UiContext; value: unknown; t: (key: string) => string; flat?: boolean } = $props();
	type Row = Readonly<Record<string, unknown>>;
	type Root = { name: string; rows: readonly Row[]; total: number; next: string | null };
	const object = (v: unknown): v is Readonly<Record<string, unknown>> =>
		typeof v === 'object' && v !== null && !Array.isArray(v);
	const roots = $derived.by(() => {
		if (!object(value)) return [];
		return Object.entries(value).flatMap(([name, held]): Root[] => {
			if (Array.isArray(held)) return [{ name, rows: held.filter(object), total: held.length, next: null }];
			if (!object(held) || !Array.isArray(held.rows)) return [];
			// a grouped row's key is its columns
			const rows: readonly Row[] = held.rows.filter(object).map(
				({ key, ...row }) =>
					object(key) ? { ...key, ...row } : key === undefined ? row : { key, ...row }
			);
			return [
				{
					name,
					rows,
					total: typeof held.total === 'number' ? held.total : rows.length,
					next: typeof held.next === 'string' ? held.next : null
				}
			];
		});
	});
	const columns = (rows: readonly Row[]) => {
		const keys = new Set<string>();
		for (const row of rows) for (const key of Object.keys(row)) keys.add(key);
		return [...keys].sort((a, b) => Number(b === 'id') - Number(a === 'id') || a.localeCompare(b));
	};
	const structured = (v: unknown) => typeof v === 'object' && v !== null;
</script>

<div class="grid gap-2" data-read-table>
	{#each roots as root (root.name)}
		{@const cols = columns(root.rows)}
		<!-- a structured cell opens in its column: one needs a readable measure, so the table scrolls instead of squeezing it -->
		{@const fixed = cols.length > 4 || root.rows.some((row) => Object.values(row).some(structured))}
		<section class={flat ? 'min-w-0 overflow-hidden' : 'min-w-0 overflow-hidden rounded-md border bg-background'}>
			{#if !flat}
				<header class="flex items-center gap-2 border-b bg-muted/40 px-2 py-1">
					<span class="truncate font-mono text-micro">{root.name}</span>
					<span class="ml-auto shrink-0 text-meta">{root.total} {t(root.total === 1 ? 'row' : 'rows')}</span>
				</header>
			{/if}
			{#if root.rows.length === 0}<p class="px-2 py-2 text-meta">{t('No rows')}</p>{/if}
			{#if root.rows.length > 0}
				<div class="max-h-56 overflow-auto">
					<table
						class="w-full table-fixed border-collapse text-micro"
						style:min-width={fixed ? `${cols.length * 12}rem` : undefined}
					>
						<colgroup>
							{#each cols as column (column)}
								<col style={fixed ? 'width: 12rem' : `width: ${100 / cols.length}%`} />
							{/each}
						</colgroup>
						<thead class="sticky top-0 z-10 bg-muted/85 text-left text-meta">
							<tr>
								{#each cols as column (column)}
									<th class="truncate border-b px-2.5 py-1.5 font-medium" title={column}>{column}</th>
								{/each}
							</tr>
						</thead>
						<tbody>
							{#each root.rows as row, index (typeof row.id === 'string' ? row.id : index)}
								<tr class="border-b border-border/70 last:border-0">
									{#each cols as column (column)}
										{@const cell = row[column]}
										<td class="min-w-0 break-words px-2.5 py-1.5 align-top">
											{#if cell === null || cell === undefined}
												<span class="text-muted-foreground">—</span>
											{:else if structured(cell)}
												<details class="min-w-0">
													<summary class="cursor-pointer select-none text-muted-foreground hover:text-foreground"
														>{Array.isArray(cell) ? t('{count} items').replace('{count}', String(cell.length)) : t('Open')}</summary
													>
													<div class="mt-1.5 max-h-40 min-w-0 overflow-auto">
														<StructuredData {ctx}
															value={decodeJson(cell)}
															name={column}
															frame={false}
														/>
													</div>
												</details>
											{:else}{String(cell)}{/if}
										</td>
									{/each}
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if root.next !== null}<p class="border-t px-2 py-1 text-meta">{t('More rows available')}</p>{/if}
			{/if}
		</section>
	{/each}
</div>
