<!--
@component
Lines of the workspace's log as a person reads them, under the day each was written: when, who or what made it, and what
happened; a line opens for its whole message and everything it holds. Every log is drawn by it: the workspace's, a
connection's and a run's.
-->
<script lang="ts">
	import { Button, format, Icon, open_record, StructuredData, type UiContext } from '@norbital-ai/ui';
	import type { LogLine } from '../../decl/workspace-client.ts';
	import { ICONS, say, type Said } from './say.ts';

	let {
		ctx,
		rows,
		technical = false,
		who = true,
		on_run,
		locale,
		t
	}: {
		ctx: UiContext;
		/** In the order they are shown. */
		rows: readonly LogLine[];
		/** Also the lines for whoever works on the workspace (model calls, decisions). */
		technical?: boolean;
		/** A column of who made each line; off where one maker made them all, and only a line of another names them. */
		who?: boolean;
		/** Opens a run, where the place has somewhere to open it. */
		on_run?: ((run: string) => void) | undefined;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const when = (at: string) => format({ kind: 'instant' }, at, { locale });
	const clock = $derived(
		new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
	);
	const day = $derived(new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }));
	type Line = { readonly row: LogLine; readonly said: Said };
	const days = $derived.by(() => {
		const out: { readonly day: string; readonly lines: Line[] }[] = [];
		for (const row of rows) {
			const said = say(row, { t, when });
			if (said.technical && !technical) continue;
			const name = day.format(new Date(row.at)),
				last = out.at(-1);
			if (last?.day === name) last.lines.push({ row, said });
			else out.push({ day: name, lines: [{ row, said }] });
		}
		return out;
	});
	let open = $state<string | null>(null);
	/** The line as `ctx.logs.list` answers it, less what it leaves empty. */
	const everything = ({ id: _id, attributes, ...line }: LogLine) =>
		Object.fromEntries(Object.entries({ ...line, ...attributes }).filter(([, value]) => value !== null));
	const OWN = ICONS.connection;
	const TONE = { plain: 'bg-border', good: 'bg-success', warn: 'bg-warning', error: 'bg-destructive' } as const;
</script>

{#each days as group (group.day)}
	<section aria-label={group.day}>
		<h4 class="sticky top-0 z-10 bg-background/95 py-1.5 text-meta backdrop-blur in-data-[connector]:bg-card/95">{group.day}</h4>
		<ol>
			{#each group.lines as { row, said } (row.id)}
				{@const opened = open === row.id}
				<li class="border-b border-border/60 last:border-0" data-log-line={row.event} data-log-tone={said.tone}>
					<button
						type="button"
						class={[
							'grid w-full items-center gap-x-3 rounded-sm px-1 py-1.5 text-left text-sm outline-hidden hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
							who
								? 'grid-cols-[0.5rem_4.5rem_minmax(0,13rem)_minmax(0,1fr)] @max-2xl:grid-cols-[0.5rem_4.5rem_minmax(0,1fr)]'
								: 'grid-cols-[0.5rem_4.5rem_minmax(0,1fr)]'
						]}
						aria-expanded={opened}
						onclick={() => (open = opened ? null : row.id)}
					>
						<span class="size-1.5 rounded-full {TONE[said.tone]}" aria-hidden="true"></span>
						<time class="text-meta tabular-nums" datetime={row.at} title={when(row.at)}
							>{clock.format(new Date(row.at))}</time
						>
						{#if who}
							<span class="flex min-w-0 items-center gap-1.5 text-muted-foreground">
								<Icon name={said.icon} class="size-3.5 shrink-0" />
								<span class="truncate" title={said.who}>{said.who}</span>
							</span>
						{/if}
						<span class={['truncate', who && '@max-2xl:col-span-full @max-2xl:pl-8']}>
							{#if !who && said.icon !== OWN}<span class="text-muted-foreground">{said.who} · </span>{/if}
							<span class={said.tone === 'error' ? 'text-destructive' : undefined}>{said.text}</span>
							{#if said.detail !== null}<span class="text-muted-foreground"> · {said.detail}</span>{/if}
						</span>
					</button>
					{#if opened}
						<div class="flex flex-col items-start gap-3 px-1 pt-1 pb-3 pl-8 text-sm" data-log-detail>
							<p class="whitespace-pre-wrap wrap-anywhere">
								{said.text}{#if said.detail !== null}<br /><span class="text-muted-foreground">{said.detail}</span>{/if}
							</p>
							{#if said.record !== null || (row.run !== null && on_run !== undefined)}
								<div class="flex flex-wrap gap-2">
									{#if said.record !== null}
										{@const record = said.record}
										<Button variant="outline" onclick={() => open_record(record.model, record.id)}
											>{t('Open the record')}</Button
										>
									{/if}
									{#if row.run !== null && on_run !== undefined}
										{@const run = row.run}
										<Button variant="outline" onclick={() => on_run(run)}>{t('Open the run')}</Button>
									{/if}
								</div>
							{/if}
							<details class="w-full text-xs text-muted-foreground">
								<summary class="cursor-pointer">{t('Everything this line holds')}</summary>
								<div class="mt-2 max-h-72 overflow-auto">
									<StructuredData
										{ctx}
										value={everything(row)}
										name={row.event}
									/>
								</div>
							</details>
						</div>
					{/if}
				</li>
			{/each}
		</ol>
	</section>
{/each}
