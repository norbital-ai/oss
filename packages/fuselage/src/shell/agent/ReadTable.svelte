<!--
	Records as a table: columns from the rows themselves, structured cells open as the shared data renderer. The panel
	never prints raw JSON.
-->
<script lang="ts">
	import { StructuredData, type UiContext } from '@norbital-ai/ui';
	import type { Json } from '../../decl/values.ts';
	import type { JsonObject } from './json.ts';

	let {
		ctx,
		rows,
		t
	}: { ctx: UiContext; rows: readonly JsonObject[]; t: (key: string) => string } = $props();
	const columns = $derived(
		[...new Set(rows.flatMap((row) => Object.keys(row)))].sort(
			(a, b) => Number(b === 'id') - Number(a === 'id') || a.localeCompare(b)
		)
	);
	const structured = (cell: Json | undefined) => typeof cell === 'object' && cell !== null;
	/** A structured cell opens in its column: one needs a readable measure, so the table scrolls instead of squeezing it. */
	const fixed = $derived(
		columns.length > 4 || rows.some((row) => Object.values(row).some(structured))
	);
</script>

<section class="min-w-0 overflow-hidden" data-read-table>
	{#if rows.length === 0}
		<p class="px-2 py-2 text-meta">{t('No rows')}</p>
	{:else}
		<div class="max-h-56 overflow-auto">
			<table
				class="w-full table-fixed border-collapse text-micro"
				style:min-width={fixed ? `${columns.length * 12}rem` : undefined}
			>
				<colgroup>
					{#each columns as column (column)}
						<col style:width={fixed ? '12rem' : `${100 / columns.length}%`} />
					{/each}
				</colgroup>
				<thead class="sticky top-0 z-10 bg-muted/85 text-left text-meta">
					<tr>
						{#each columns as column (column)}
							<th class="truncate border-b px-2.5 py-1.5 font-medium" title={column}>{column}</th>
						{/each}
					</tr>
				</thead>
				<tbody>
					{#each rows as row, index (typeof row['id'] === 'string' ? row['id'] : index)}
						<tr class="border-b border-border/70 last:border-0">
							{#each columns as column (column)}
								{@const cell = row[column]}
								<td class="min-w-0 break-words px-2.5 py-1.5 align-top">
									{#if cell === null || cell === undefined}
										<span class="text-muted-foreground">—</span>
									{:else if structured(cell)}
										<details class="min-w-0">
											<summary
												class="cursor-pointer select-none text-muted-foreground hover:text-foreground"
												>{Array.isArray(cell)
													? t('{count} items').replace('{count}', String(cell.length))
													: t('Open')}</summary
											>
											<div class="mt-1.5 max-h-40 min-w-0 overflow-auto">
												<StructuredData {ctx} value={cell} name={column} frame={false} />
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
	{/if}
</section>
