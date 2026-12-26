<!--
	What a connection has been doing: how fresh it is in one line, what needs someone's attention with the acts that
	settle it, then its log. Everything here is the connection's alone.
-->
<script lang="ts" module>
	import type { Effect as Work } from 'effect';
	import type { LogsRead } from '../../decl/workspace-client.ts';
	import type { SyncDeadLetter, SyncHealth } from '../../engine/sync/health-schema.ts';
	import type { ShellApi } from '../api-types.ts';

	type Call<A> = Work.Effect<A, { readonly message: string }>;
	/** Where a connection's activity is read, and who may settle what stopped. */
	export type ActivitySource = {
		readonly log: ShellApi['logs']['list'];
		/** Its reads and writes, where the definition syncs. */
		readonly sync?:
			| {
					readonly health: (instance: string) => Call<SyncHealth>;
					/** The writes that stopped, and settling them: an administrator's. */
					readonly stopped?: {
						readonly list: (instance: string) => Call<readonly SyncDeadLetter[]>;
						readonly retry: (instance: string) => Call<unknown>;
						readonly retire: (instance: string, ids: readonly string[]) => Call<unknown>;
					};
			  }
			| undefined;
	};
</script>

<script lang="ts">
	import { Effect } from 'effect';
	import { Button, confirm_action, label, open_record, SegmentedControl, type UiContext } from '@norbital-ai/ui';
	import { attach, fork, observe_once } from '@norbital-ai/ui/effect';
	import { Cluster } from '@norbital-ai/ui/layout';
	import { visible } from '../../page/stream.ts';
	import { time_ago } from '../i18n.ts';
	import LogDays from '../logs/LogDays.svelte';
	import LogFeed from '../logs/LogFeed.svelte';

	let {
		ctx,
		instance,
		source,
		locale,
		t
	}: {
		ctx: UiContext;
		instance: string;
		source: ActivitySource;
		locale: string;
		t: (key: string) => string;
	} = $props();

	let shown = $state<'all' | 'problems'>('all');
	let days = $state.raw<Pick<LogsRead, 'since' | 'until'>>({});
	const health = observe_once(() => source.sync?.health(instance) ?? null);
	const stopped = observe_once(() => source.sync?.stopped?.list(instance) ?? null);
	const refresh = Effect.suspend(() => Effect.andThen(health.refetch(), stopped.refetch()));
	const every = Effect.sleep('10 seconds').pipe(Effect.andThen(visible), Effect.andThen(refresh), Effect.forever);
	const ago = (at: string) => time_ago(at, locale);
	const said = $derived.by(() => {
		const now = health.current;
		if (now === undefined) return [];
		return [
			now.last_read_at === null ? t('Not read yet') : t('Last checked {when}').replace('{when}', ago(now.last_read_at)),
			...(now.last_change_at === null ? [] : [t('last change {when}').replace('{when}', ago(now.last_change_at))]),
			...(now.pending === 0 ? [] : [t('{count} waiting to be sent').replace('{count}', String(now.pending))])
		];
	});

	/** Writes that stopped together, for one reason: settled together. */
	const groups = $derived(
		[...Map.groupBy(stopped.current ?? [], (letter) => letter.snapshot_group ?? letter.id).values()].flatMap(
			(letters) => (letters[0] === undefined ? [] : [{ first: letters[0], letters }])
		)
	);
	let working = $state(false);
	let error = $state<string | null>(null);
	const settle = (work: Call<unknown>) => {
		if (working) return;
		working = true;
		error = null;
		fork(
			work.pipe(
				Effect.andThen(refresh),
				Effect.ensuring(
					Effect.sync(() => {
						working = false;
					})
				)
			),
			(cause) => {
				error = cause.message;
			}
		);
	};
	const stop = (letters: readonly SyncDeadLetter[]) =>
		fork(
			confirm_action({
				title: t(letters.length === 1 ? 'Stop trying to send this change?' : 'Stop trying to send these {count} changes?').replace(
					'{count}',
					String(letters.length)
				),
				body: t('It stays as it is here and is not sent. Later changes to the same record can go out again.'),
				confirm_label: t('Stop trying'),
				cancel_label: t('Cancel')
			}).pipe(
				Effect.map((confirmed) => {
					const retire = source.sync?.stopped?.retire;
					if (confirmed && retire !== undefined) settle(retire(instance, letters.map(({ id }) => id)));
				})
			)
		);
</script>

<div class="flex h-full min-h-0 min-w-0 flex-col gap-3" data-connection-activity {@attach attach(() => every)}>
	{#if source.sync !== undefined}
		<!-- its line is kept while the first read is out, so what follows does not move when it lands -->
		<p class="min-h-5 max-w-full min-w-0 shrink-0 truncate text-meta" aria-live="polite" data-connection-freshness>
			{said.join(' · ')}{#if health.error !== undefined}{t(health.error.message)}{/if}
		</p>
		{#if health.current?.webhooks_quiet}
			<p class="text-sm text-warning">
				{t('The other side has stopped telling us about changes; we find them by checking instead.')}
			</p>
		{/if}
		{#if health.current !== undefined && (groups.length > 0 || health.current.initialization !== null)}
			<section class="max-h-56 shrink-0 overflow-y-auto rounded-md bg-tone-warning-bg/60 px-3 py-2 text-sm" data-connection-stopped>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<p class="font-medium">
						{health.current.initialization !== null
							? t('The first copy did not finish')
							: t('{count} changes could not be sent').replace('{count}', String(health.current.dead))}
					</p>
					<Button
						variant="outline"
						disabled={working}
						onclick={() => {
							const retry = source.sync?.stopped?.retry;
							if (retry !== undefined) settle(retry(instance));
						}}>{t('Try again')}</Button
					>
				</div>
				{#if health.current.initialization?.message}<p class="text-destructive wrap-anywhere">{health.current.initialization.message}</p>{/if}
				<ul>
					{#each groups as { first, letters } (first.id)}
						<li class="group flex min-w-0 items-center gap-3 border-t border-border/60 py-1.5 first:border-0">
							<span class="min-w-0 flex-1">
								<span class="block truncate">
									{label({ t }, first.model)}{letters.length > 1 ? ` × ${letters.length}` : ''}
									<span class="text-muted-foreground">· {ago(first.at)}</span>
								</span>
								<span class="block truncate text-muted-foreground" title={first.message ?? undefined}>{first.message ?? t('No reason was given')}</span>
							</span>
							<span class="flex shrink-0 gap-1 pointer-fine:opacity-0 pointer-fine:group-focus-within:opacity-100 pointer-fine:group-hover:opacity-100">
								{#if letters.length === 1}
									<Button variant="ghost" onclick={() => open_record(first.model, first.record)}>{t('Open')}</Button>
								{/if}
								<Button variant="ghost" disabled={working} onclick={() => stop(letters)}>{t('Stop trying')}</Button>
							</span>
						</li>
					{/each}
				</ul>
			</section>
		{/if}
		{#if error !== null}<p role="alert" class="text-sm text-destructive">{t(error)}</p>{/if}
	{/if}
	<Cluster>
		<SegmentedControl
			label={t('Which lines')}
			options={[
				{ value: 'all', label: t('Everything') },
				{ value: 'problems', label: t('Problems') }
			]}
			value={shown}
			on_change={(value) => {
				shown = value;
			}}
		/>
		<LogDays {ctx} bind:days {t} />
	</Cluster>
	<LogFeed
		{ctx}
		read={source.log}
		query={{ connection: instance, ...days }}
		problems={shown === 'problems'}
		who={false}
		empty={days.since !== undefined || days.until !== undefined
			? { title: t('No lines match'), hint: t('Try other days.') }
			: shown === 'problems'
				? { title: t('No problems'), hint: t('Nothing this connection did has failed lately.') }
				: {
						title: t('Nothing yet'),
						hint: t('What this connection reads, sends and fails at is written here as it happens.')
					}}
		{locale}
		{t}
	/>
</div>
