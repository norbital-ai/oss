<!--
	The command center's log: every line the workspace wrote, rendered with `@norbital-ai/ui/logs`
	`<LogViewer>`, server-filtered via the capability-restricted `ViewPopover`, with opt-in Live
	tailing, Refresh, loaded-page density strip, and wide split `<LogInspector>` with Pivot-filter
	and entity navigation.
-->
<script lang="ts">
	import { EmptyState, viewState, type Catalog, type Offer, type UiContext } from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { attach, fork, observe_once } from '@norbital-ai/ui/effect';
	import { LogViewer } from '@norbital-ai/ui/logs';
	import { Effect } from 'effect';
	import type { LogLine, LogsRead } from '../../decl/workspace-client.ts';
	import { visible } from '../../page/stream.ts';
	import type { ShellApi } from '../api-types.ts';
	import {
		applyPivotFilter,
		BACKEND_FILTER_CAPABILITIES,
		fieldOffers,
		instantRangeOffers,
		LOG_LEVELS,
		LOG_MAKERS,
		logLineToEntry,
		lowerLogWhere
	} from './entries.ts';
	import { automation_name } from './phrase.ts';

	const PAGE = 100;

	let {
		ctx,
		api,
		automations,
		on_run,
		on_conversation = null,
		locale,
		t
	}: {
		ctx: UiContext;
		api: Pick<ShellApi, 'logs' | 'settings'>;
		automations: readonly string[];
		on_run: (run: string) => void;
		on_conversation?: ((id: string) => void) | null;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const settings = observe_once(() => api.settings());
	const memberName = (id: string | null) => {
		const member = settings.current?.members.find((m) => m.id === id);
		return member?.name || member?.email || member?.phone || '';
	};

	const logCatalog = $derived<Catalog>({
		$logs: {
			label: ['event'],
			fields: {
				level: { kind: 'enum', values: [...LOG_LEVELS] },
				at: { kind: 'instant' },
				by: { kind: 'enum', values: LOG_MAKERS.map((m) => m.value) },
				event: { kind: 'text' },
				person: { kind: 'text' },
				connection: { kind: 'text' },
				automation: { kind: 'text' },
				envoy: { kind: 'text' },
				run: { kind: 'text' },
				conversation: { kind: 'text' },
				invocation: { kind: 'text' },
				technical: { kind: 'bool' }
			},
			relations: {}
		}
	});

	const logOffers = $derived.by((): readonly Offer[] => {
		const people = (settings.current?.members ?? []).map(({ id }) => ({
			value: id,
			label: memberName(id) || id
		}));
		const connections = (settings.current?.instances ?? []).map(({ id, name, owner }) => ({
			value: id,
			label: owner === null ? name : `${name} · ${memberName(owner)}`
		}));
		const autoOptions = automations.map((name) => ({
			value: name,
			label: automation_name(t, name)
		}));
		const envoys = (settings.current?.envoys ?? []).map(({ id, name }) => ({
			value: id,
			label: name
		}));
		const eq = [{ op: 'eq', opLabel: t('is') }] as const;
		const inEq = [
			{ op: 'in', opLabel: t('is any of') },
			{ op: 'eq', opLabel: t('is') }
		] as const;

		return [
			...fieldOffers(
				'level',
				t('Level'),
				'enum',
				inEq,
				LOG_LEVELS.map((v) => ({ value: v, label: v.toUpperCase() }))
			),
			...instantRangeOffers(t('Time'), t),
			...fieldOffers(
				'by',
				t('Made by'),
				'enum',
				inEq,
				LOG_MAKERS.map((m) => ({ value: m.value, label: t(m.label) }))
			),
			...fieldOffers('event', t('Event'), 'text', eq),
			...fieldOffers('person', t('Person'), 'text', eq, people),
			...fieldOffers('connection', t('Connection'), 'text', eq, connections),
			...fieldOffers('automation', t('Automation'), 'text', eq, autoOptions),
			...fieldOffers('envoy', t('Envoy'), 'text', eq, envoys),
			...fieldOffers('run', t('Run ID'), 'text', eq),
			...fieldOffers('conversation', t('Conversation ID'), 'text', eq),
			...fieldOffers('invocation', t('Invocation ID'), 'text', eq),
			...fieldOffers('technical', t('Technical lines'), 'bool', eq, [
				{ value: false, label: t('Hidden') },
				{ value: true, label: t('Shown') }
			])
		];
	});

	const view = viewState(() => ctx, {
		key: () => 'logs',
		model: () => '$logs',
		catalog: () => logCatalog,
		offers: () => logOffers,
		initial_filter: () => ({ technical: { eq: false } })
	});

	let searchQuery = $state('');
	let committedSearch = $state('');
	let live = $state(false);

	const query = $derived<LogsRead>({
		...lowerLogWhere(view.where),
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
		return api.logs.list(req).pipe(Effect.map((page) => ({ asked, ...page })));
	});
	const rest = observe_once(() => {
		const cursor = older;
		if (cursor === null || cursor.key !== key) return null;
		const req = query;
		return api.logs
			.list({ ...req, after: cursor.after })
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

	// Opt-in Live tailing: polls every 5s while visible and live === true.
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
				on_run,
				on_conversation: on_conversation ?? undefined
			})
		)
	);
	const narrowed = $derived(committedSearch !== '' || view.rows.length > 0);
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-logs {@attach attach(() => liveLoop)}>
	<LogViewer
		{ctx}
		rows={entries}
		columns={[
			{ key: 'source', label: t('Made by'), width: '11rem', hide_narrow: true },
			{ key: 'event', label: t('Event'), width: '10rem', hide_narrow: true }
		]}
		filter={{
			view,
			catalog: logCatalog,
			model: '$logs',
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
		histogram
		on_pivot={(pivot) => applyPivotFilter(view, pivot)}
		error={newest.error?.message ?? null}
		export_name="workspace-logs"
		class="min-h-0 flex-1"
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="history"
				title={narrowed ? t('No lines match') : t('Nothing yet')}
				hint={narrowed
					? t('Try other filters or other words.')
					: t(
							'What people, automations, connections and Norbius do is written here as it happens.'
						)}
			/>
		{/snippet}
	</LogViewer>
</div>
