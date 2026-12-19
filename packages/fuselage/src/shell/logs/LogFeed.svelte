<!--
@component
The workspace's log, newest first (`LogLines`). It reads the host's log by `query` and stays live while the page is
visible: new lines join at the top, older pages at the foot. It fills its parent and scrolls inside it.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { Button, EmptyState, type UiContext } from '@norbital-ai/ui';
	import { attach, fork, observe_once } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Scroll } from '@norbital-ai/ui/layout';
	import type { LogQuery, LogRow } from '@norbital-ai/host-api';
	import { visible } from '../../page/stream.ts';
	import LogLines from './LogLines.svelte';
	import { say } from './say.ts';

	const PAGE = 100;
	let {
		ctx,
		read,
		query,
		problems = false,
		technical = false,
		who = true,
		empty,
		on_run,
		locale,
		t
	}: {
		ctx: UiContext;
		read: (query: LogQuery) => Effect.Effect<readonly LogRow[], { readonly message: string }>;
		/** Whose lines, and which. */
		query: Pick<LogQuery, 'text' | 'by' | 'person' | 'automation' | 'envoy' | 'connection' | 'run' | 'conversation' | 'since' | 'until'>;
		/** The warnings and errors alone. */
		problems?: boolean;
		/** Also the lines for whoever works on the workspace (model calls, decisions). */
		technical?: boolean;
		/** A column of who made each line; off in a connection's own log, where only a line someone else made names them. */
		who?: boolean;
		empty: { readonly title: string; readonly hint: string };
		/** Opens a run, where the place has somewhere to open it. */
		on_run?: ((run: string) => void) | undefined;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const key = $derived(JSON.stringify([query, problems]));
	type Held = { readonly key: string; readonly rows: readonly LogRow[]; readonly more: boolean };
	let held = $state.raw<Held | null>(null);
	let older = $state.raw<{ readonly key: string; readonly before: string } | null>(null);
	const pageOf = (asked: string, cursor: { before?: string }) =>
		read({ ...query, ...cursor, ...(problems ? { min: 'warn' as const } : {}), limit: PAGE }).pipe(Effect.map((rows) => ({ asked, rows })));
	const newest = observe_once(() => pageOf(key, {}));
	const rest = observe_once(() => (older?.key === key ? pageOf(key, { before: older.before }) : null));
	watch(
		() => newest.current,
		(page) => {
			if (page === undefined) return;
			const known = held?.key === page.asked ? held : null;
			const ids = new Set(known?.rows.map((row) => row.id));
			const fresh = page.rows.filter((row) => !ids.has(row.id));
			if (known === null) held = { key: page.asked, rows: page.rows, more: page.rows.length === PAGE };
			else if (fresh.length > 0) held = { ...known, rows: [...fresh, ...known.rows] };
		}
	);
	watch(
		() => rest.current,
		(page) => {
			if (page === undefined || held?.key !== page.asked) return;
			const ids = new Set(held.rows.map((row) => row.id));
			held = {
				...held,
				rows: [...held.rows, ...page.rows.filter((row) => !ids.has(row.id))],
				more: page.rows.length === PAGE
			};
		}
	);
	const every = Effect.sleep('5 seconds').pipe(
		Effect.andThen(visible),
		Effect.andThen(Effect.suspend(() => (newest.loading ? Effect.void : Effect.sync(() => fork(newest.refetch()))))),
		Effect.forever
	);

	const shown = $derived(held?.key === key ? held : null);
	/** Nothing of what was read is shown: the rest is for whoever works on the workspace. */
	const nothing = $derived(
		shown !== null && (technical ? shown.rows.length === 0 : shown.rows.every((row) => say(row, { t, when: String }).technical))
	);
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-log-feed {@attach attach(() => every)}>
	{#if newest.error !== undefined && shown === null}
		<p role="alert" class="text-sm text-destructive">{t(newest.error.message)}</p>
	{:else if shown === null}
		<div class="flex flex-col gap-3 py-2" aria-busy="true" aria-label={t('Loading…')}>
			{#each [62, 48, 71, 55, 66, 40] as width, i (i)}
				<div class="h-4 animate-pulse rounded bg-muted motion-reduce:animate-none" style:width="{width}%"></div>
			{/each}
		</div>
	{:else if nothing}
		<EmptyState variant="inset" size="fill" icon="history" title={empty.title} hint={empty.hint} />
	{:else}
		<Scroll name="log-feed" size="fill" layout="stack" gap="none">
			<LogLines {ctx} rows={shown.rows} {technical} {who} {on_run} {locale} {t} />
			{#if shown.more}
				<div class="py-2">
					<Button
						variant="ghost"
						disabled={rest.loading}
						onclick={() => {
							const last = shown.rows.at(-1);
							if (last !== undefined) older = { key, before: last.id };
						}}>{t('Older')}</Button
					>
				</div>
			{/if}
		</Scroll>
	{/if}
</div>
