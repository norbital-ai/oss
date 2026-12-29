<!--
	What a connection has been doing: how fresh it is in one line, what needs someone's attention with the acts that
	settle it, then its log rendered via `@norbital-ai/ui/logs` `<LogViewer>` scoped to this connection.
-->
<script lang="ts" module>
	import type { Effect as Work } from 'effect';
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
	import {
		Button,
		confirm_action,
		EmptyState,
		label,
		open_record,
		viewState,
		type Catalog,
		type Offer,
		type UiContext
	} from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { attach, fork, observe_once } from '@norbital-ai/ui/effect';
	import { LogViewer } from '@norbital-ai/ui/logs';
	import type { LogLine, LogsRead } from '../../decl/workspace-client.ts';
	import { visible } from '../../page/stream.ts';
	import { time_ago } from '../i18n.ts';
	import {
		applyPivotFilter,
		BACKEND_FILTER_CAPABILITIES,
		fieldOffers,
		instantRangeOffers,
		LOG_LEVELS,
		LOG_MAKERS,
		logLineToEntry,
		lowerLogWhere
	} from '../logs/entries.ts';

	const PAGE = 100;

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

	const health = observe_once(() => source.sync?.health(instance) ?? null);
	const stopped = observe_once(() => source.sync?.stopped?.list(instance) ?? null);
	const refreshSync = Effect.suspend(() => Effect.andThen(health.refetch(), stopped.refetch()));
	const syncLoop = Effect.sleep('10 seconds').pipe(
		Effect.andThen(visible),
		Effect.andThen(refreshSync),
		Effect.forever
	);
	const ago = (at: string) => time_ago(at, locale);
	const said = $derived.by(() => {
		const now = health.current;
		if (now === undefined) return [];
		return [
			now.last_read_at === null
				? t('Not read yet')
				: t('Last checked {when}').replace('{when}', ago(now.last_read_at)),
			...(now.last_change_at === null
				? []
				: [t('last change {when}').replace('{when}', ago(now.last_change_at))]),
			...(now.pending === 0
				? []
				: [t('{count} waiting to be sent').replace('{count}', String(now.pending))])
		];
	});

	/** Writes that stopped together, for one reason: settled together. */
	const groups = $derived(
		[
			...Map.groupBy(stopped.current ?? [], (letter) => letter.snapshot_group ?? letter.id).values()
		].flatMap((letters) => (letters[0] === undefined ? [] : [{ first: letters[0], letters }]))
	);
	let working = $state(false);
	let syncError = $state<string | null>(null);
	const settle = (work: Call<unknown>) => {
		if (working) return;
		working = true;
		syncError = null;
		fork(
			work.pipe(
				Effect.andThen(refreshSync),
				Effect.ensuring(
					Effect.sync(() => {
						working = false;
					})
				)
			),
			(cause) => {
				syncError = cause.message;
			}
		);
	};
	const stop = (letters: readonly SyncDeadLetter[]) =>
		fork(
			confirm_action({
				title: t(
					letters.length === 1
						? 'Stop trying to send this change?'
						: 'Stop trying to send these {count} changes?'
				).replace('{count}', String(letters.length)),
				body: t(
					'It stays as it is here and is not sent. Later changes to the same record can go out again.'
				),
				confirm_label: t('Stop trying'),
				cancel_label: t('Cancel')
			}).pipe(
				Effect.map((confirmed) => {
					const retire = source.sync?.stopped?.retire;
					if (confirmed && retire !== undefined)
						settle(
							retire(
								instance,
								letters.map(({ id }) => id)
							)
						);
				})
			)
		);

	// ── connection-scoped LogViewer ──
	const logCatalog: Catalog = {
		$conn_logs: {
			label: ['event'],
			fields: {
				level: { kind: 'enum', values: [...LOG_LEVELS] },
				at: { kind: 'instant' },
				by: { kind: 'enum', values: LOG_MAKERS.map((m) => m.value) },
				event: { kind: 'text' },
				technical: { kind: 'bool' }
			},
			relations: {}
		}
	};
	const logOffers = $derived<readonly Offer[]>([
		...fieldOffers(
			'level',
			t('Level'),
			'enum',
			[
				{ op: 'in', opLabel: t('is any of') },
				{ op: 'eq', opLabel: t('is') }
			],
			LOG_LEVELS.map((v) => ({ value: v, label: v.toUpperCase() }))
		),
		...instantRangeOffers(t('Time'), t),
		...fieldOffers(
			'by',
			t('Made by'),
			'enum',
			[
				{ op: 'in', opLabel: t('is any of') },
				{ op: 'eq', opLabel: t('is') }
			],
			LOG_MAKERS.map((m) => ({ value: m.value, label: t(m.label) }))
		),
		...fieldOffers('event', t('Event'), 'text', [{ op: 'eq', opLabel: t('is') }]),
		...fieldOffers(
			'technical',
			t('Technical lines'),
			'bool',
			[{ op: 'eq', opLabel: t('is') }],
			[
				{ value: false, label: t('Hidden') },
				{ value: true, label: t('Shown') }
			]
		)
	]);
	const view = viewState(() => ctx, {
		key: () => 'conn-logs',
		model: () => '$conn_logs',
		catalog: () => logCatalog,
		offers: () => logOffers,
		initial_filter: () => ({ technical: { eq: false } }),
		persist: () => false
	});

	let searchQuery = $state('');
	let committedSearch = $state('');
	let live = $state(false);

	const query = $derived<LogsRead>({
		...lowerLogWhere(view.where),
		connection: instance,
		...(committedSearch === '' ? {} : { text: committedSearch }),
		limit: PAGE
	});
	const key = $derived(JSON.stringify(query));

	type Held = {
		readonly key: string;
		readonly rows: readonly LogLine[];
		readonly next: string | null;
	};
	let held = $state.raw<Held | null>(null);
	let older = $state.raw<{ readonly key: string; readonly after: string } | null>(null);

	const newest = observe_once(() => {
		const asked = key;
		const req = query;
		return source.log(req).pipe(Effect.map((page) => ({ asked, ...page })));
	});
	const rest = observe_once(() => {
		const cursor = older;
		if (cursor === null || cursor.key !== key) return null;
		const req = query;
		return source
			.log({ ...req, after: cursor.after })
			.pipe(Effect.map((page) => ({ asked: cursor.key, ...page })));
	});

	watch(
		() => newest.current,
		(page) => {
			if (page === undefined) return;
			const known = held?.key === page.asked ? held : null;
			if (known === null) {
				held = { key: page.asked, rows: page.rows, next: page.next };
				return;
			}
			const ids = new Set(known.rows.map((row) => row.id));
			const fresh = page.rows.filter((row) => !ids.has(row.id));
			if (fresh.length > 0) held = { ...known, rows: [...fresh, ...known.rows] };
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
				next: page.next
			};
		}
	);

	const liveLoop = Effect.sleep('5 seconds').pipe(
		Effect.andThen(visible),
		Effect.andThen(
			Effect.suspend(() =>
				live && !newest.loading ? Effect.sync(() => fork(newest.refetch())) : Effect.void
			)
		),
		Effect.forever
	);

	const shown = $derived(held?.key === key ? held : null);
	const entries = $derived(
		(shown?.rows ?? []).map((row) =>
			logLineToEntry(row, {
				t,
				locale,
				pivots: new Set(['level', 'by', 'event'])
			})
		)
	);
	const narrowed = $derived(committedSearch !== '' || view.rows.length > 0);
</script>

<div
	class="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-3"
	data-connection-activity
	{@attach attach(() => Effect.all([syncLoop, liveLoop], { concurrency: 'unbounded' }))}
>
	{#if source.sync !== undefined}
		<!-- its line is kept while the first read is out, so what follows does not move when it lands -->
		<p
			class="min-h-5 max-w-full min-w-0 shrink-0 truncate text-meta"
			aria-live="polite"
			data-connection-freshness
		>
			{said.join(' · ')}{#if health.error !== undefined}{t(health.error.message)}{/if}
		</p>
		{#if health.current?.webhooks_quiet}
			<p class="text-sm text-warning">
				{t(
					'The other side has stopped telling us about changes; we find them by checking instead.'
				)}
			</p>
		{/if}
		{#if health.current !== undefined && (groups.length > 0 || health.current.initialization !== null)}
			<section
				class="max-h-56 shrink-0 overflow-y-auto rounded-md bg-tone-warning-bg/60 px-3 py-2 text-sm"
				data-connection-stopped
			>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<p class="font-medium">
						{health.current.initialization !== null
							? t('The first copy did not finish')
							: t('{count} changes could not be sent').replace(
									'{count}',
									String(health.current.dead)
								)}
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
				{#if health.current.initialization?.message}<p class="text-destructive wrap-anywhere">
						{health.current.initialization.message}
					</p>{/if}
				<ul>
					{#each groups as { first, letters } (first.id)}
						<li
							class="group flex min-w-0 items-center gap-3 border-t border-border/60 py-1.5 first:border-0"
						>
							<span class="min-w-0 flex-1">
								<span class="block truncate">
									{label({ t }, first.model)}{letters.length > 1 ? ` × ${letters.length}` : ''}
									<span class="text-muted-foreground">· {ago(first.at)}</span>
								</span>
								<span
									class="block truncate text-muted-foreground"
									title={first.message ?? undefined}
									>{first.message ?? t('No reason was given')}</span
								>
							</span>
							<span
								class="flex shrink-0 gap-1 pointer-fine:opacity-0 pointer-fine:group-focus-within:opacity-100 pointer-fine:group-hover:opacity-100"
							>
								{#if letters.length === 1}
									<Button variant="ghost" onclick={() => open_record(first.model, first.record)}
										>{t('Open')}</Button
									>
								{/if}
								<Button variant="ghost" disabled={working} onclick={() => stop(letters)}
									>{t('Stop trying')}</Button
								>
							</span>
						</li>
					{/each}
				</ul>
			</section>
		{/if}
		{#if syncError !== null}<p role="alert" class="text-sm text-destructive">{t(syncError)}</p>{/if}
	{/if}

	<LogViewer
		{ctx}
		rows={entries}
		columns={[{ key: 'event', label: t('Event'), width: '9.5rem', hide_narrow: true }]}
		filter={{
			view,
			catalog: logCatalog,
			model: '$conn_logs',
			capabilities: BACKEND_FILTER_CAPABILITIES,
			local: false
		}}
		bind:query={searchQuery}
		on_search={(q) => {
			committedSearch = q;
		}}
		bind:live
		on_refresh={() => {
			older = null;
			fork(newest.refetch());
		}}
		loading={newest.loading && shown === null}
		has_more={shown !== null && shown.next !== null}
		loading_more={rest.loading}
		on_load_more={() => {
			if (shown?.next) older = { key, after: shown.next };
		}}
		histogram={false}
		on_pivot={(pivot) => applyPivotFilter(view, pivot)}
		error={newest.error?.message ?? null}
		export_name={`connection-${instance}`}
		class="min-h-0 flex-1"
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="history"
				title={narrowed ? t('No lines match') : t('Nothing yet')}
				hint={narrowed
					? t('Try other filters or other words.')
					: t('What this connection reads, sends and fails at is written here as it happens.')}
			/>
		{/snippet}
	</LogViewer>
</div>
