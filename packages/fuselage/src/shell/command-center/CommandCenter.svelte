<!--
	The workspace's command center: operations across the workspace at canonical URLs
	`/workspace/command-center/{metrics,activity,logs,audit,queue,people,memory,alerts}`.
	Metrics (`metrics` -> StudioPort `telemetry`) and Activity (`activity`) read the host's `StudioPort.inspect`;
	Logs uses `@norbital-ai/ui/logs` `<LogViewer>`; Audit uses capability-restricted `ViewPopover`;
	Queue unifies automation runs, platform jobs, Norbius sessions, envoy threads and inference transcripts;
	People manages members and invitations; Memory manages Norbius's notes; Alerts configures workspace alerts.
-->
<script lang="ts">
	import { primaryTabAnchor, tourAnchor } from '../tour-dom.ts';
	import {
		TableSkeleton,
		Tabs,
		WorkspaceOperations,
		type UiContext,
		type WorkspaceOperationsData,
		type WorkspaceRange,
		type WorkspaceScope
	} from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { observe_once } from '@norbital-ai/ui/effect';
	import { AppHeader, Stack } from '@norbital-ai/ui/layout';
	import { MediaQuery } from 'svelte/reactivity';
	import type { ShellApi } from '../api-types.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { CommandCenterRoute, CommandCenterTab, ShellBoot } from '../nav.ts';
	import Audit from '../audit/Audit.svelte';
	import Logs from '../logs/Logs.svelte';
	import Runs from '../runs/Runs.svelte';
	import People from '../people/People.svelte';
	import Alerts from './Alerts.svelte';
	import Memory from './Memory.svelte';
	import type { SystemUiIntent } from '../../protocol/system-ui.ts';
	import banner from '../assets/banners/command-center.jpg';

	let {
		ctx,
		api,
		fuselage,
		t,
		tabs,
		sub,
		on_navigate,
		admin,
		startable,
		on_run,
		on_conversation,
		configuration = null,
		embedded = false
	}: {
		ctx: UiContext;
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		tabs: readonly CommandCenterTab[];
		sub: CommandCenterRoute;
		on_navigate: (href: string, replace?: boolean) => void;
		admin: boolean;
		startable: ShellBoot['startable'];
		on_run: (id: string | null) => void;
		/** Opens an inference transcript in Norbius; `null` without Norbius. */
		on_conversation: ((id: string) => void) | null;
		configuration?: SystemUiIntent | null;
		/** Omits the outer page banner when framed inside Colony's realm Command Center sidesheet. */
		embedded?: boolean;
	} = $props();

	const narrow = new MediaQuery('max-width: 47.999rem');
	const suffix = $derived(embedded ? '?embed=command-center' : '');
	const go = (path: string, replace = false) => on_navigate(`${path}${suffix}`, replace);

	const active = $derived<CommandCenterTab>(
		sub.kind !== 'root' && tabs.includes(sub.kind) ? sub.kind : (tabs[0] ?? 'queue')
	);

	// Workspace metrics (`metrics` -> API view `'telemetry'`) & Activity read the host's curated `StudioPort.inspect` endpoint.
	let range = $state<WorkspaceRange>('7d');
	const inspectingView = $derived<'telemetry' | 'activity' | null>(
		active === 'metrics' ? 'telemetry' : active === 'activity' ? 'activity' : null
	);
	const inspection = observe_once(() =>
		inspectingView !== null
			? api.studio_inspect({ range, view: inspectingView })
			: null
	);
	let shown = $state<{ view: 'telemetry' | 'activity'; data: WorkspaceOperationsData } | null>(null);
	watch(
		() => ({ view: inspectingView, next: inspection.current }),
		({ view, next }) => {
			if (view !== null && next !== undefined) shown = { view, data: next };
		}
	);
	function handleOperationsScope(next: WorkspaceScope) {
		if (next.range !== undefined) range = next.range;
	}

	const TITLES: { readonly [k in CommandCenterTab]: string } = {
		metrics: 'Metrics',
		activity: 'Activity',
		logs: 'Logs',
		audit: 'Audit',
		queue: 'Queue',
		people: 'People',
		memory: 'Memory',
		alerts: 'Alerts'
	};
	const ICONS: { readonly [k in CommandCenterTab]: string } = {
		metrics: 'lucide:activity',
		activity: 'lucide:mouse-pointer-click',
		logs: 'lucide:scroll-text',
		audit: 'concept:access',
		queue: 'concept:automations',
		people: 'lucide:users',
		memory: 'lucide:brain',
		alerts: 'lucide:bell-ring'
	};
	const tabPath = (tab: CommandCenterTab): string => {
		switch (tab) {
			case 'queue':
				return '/workspace/command-center/queue/runs';
			case 'people':
				return '/workspace/command-center/people/members';
			case 'memory':
				return '/workspace/command-center/memory/workspace';
			default:
				return `/workspace/command-center/${tab}`;
		}
	};
</script>

{#snippet body()}
	<div class="flex h-full min-h-0 min-w-0 flex-1 flex-col gap-3 pb-4">
		{#if inspectingView !== null}
			{#if inspection.error !== undefined}
				<p role="alert" class="text-xs text-destructive">{inspection.error.message}</p>
			{/if}
			{#if shown !== null && shown.view === inspectingView}
				<WorkspaceOperations
					{ctx}
					data={shown.data}
					{range}
					view={inspectingView}
					views={[inspectingView]}
					busy={inspection.loading}
					on_change={handleOperationsScope}
					{t}
				/>
			{:else if inspection.error === undefined}
				<TableSkeleton />
			{/if}
		{:else if active === 'logs'}
			<Logs
				{ctx}
				{api}
				automations={Object.keys(fuselage.automations)}
				on_run={(id) => on_run(id)}
				{on_conversation}
				locale={fuselage.locale}
				{t}
			/>
		{:else if active === 'audit'}
			<Audit
				{ctx}
				{api}
				{t}
				locale={fuselage.locale}
				catalog={fuselage.catalog}
				{admin}
				audit_id={sub.kind === 'audit' ? (sub.id ?? null) : null}
				on_select={(id) =>
					go(
						id === null
							? '/workspace/command-center/audit'
							: `/workspace/command-center/audit/${encodeURIComponent(id)}`
					)}
			/>
		{:else if active === 'queue'}
			<Runs
				{ctx}
				{api}
				{fuselage}
				{t}
				{admin}
				{startable}
				tab={sub.kind === 'queue' && sub.tab?.kind === 'automations' ? 'automations' : 'runs'}
				run={sub.kind === 'queue' && sub.tab?.kind === 'runs' ? (sub.tab.run ?? null) : null}
				automation={sub.kind === 'queue' && sub.tab?.kind === 'automations'
					? (sub.tab.name ?? null)
					: null}
				on_tab={(next) => go(`/workspace/command-center/queue/${next}`)}
				{on_run}
				on_automation={(name) =>
					go(
						name === null
							? '/workspace/command-center/queue/automations'
							: `/workspace/command-center/queue/automations/${encodeURIComponent(name)}`
					)}
				on_navigate={(href) => on_navigate(href)}
				{on_conversation}
			/>
		{:else if active === 'people'}
			<People
				{ctx}
				{api}
				{fuselage}
				{t}
				locale={fuselage.locale}
				sub={sub.kind === 'people' ? sub.tab : undefined}
				on_navigate={(href, replace) => go(href, replace)}
				{configuration}
			/>
		{:else if active === 'memory'}
			<Memory
				{api}
				{t}
				locale={fuselage.locale}
				selected_owner={sub.kind === 'memory' ? sub.owner : undefined}
				on_owner={(owner) =>
					go(`/workspace/command-center/memory/${encodeURIComponent(owner)}`)}
			/>
		{:else if active === 'alerts'}
			<Alerts {api} {t} locale={fuselage.locale} />
		{/if}
	</div>
{/snippet}

<Stack gap="none" size="fill" class="bg-background">
	<!-- a phone's top bar or Colony's tunnel sheet header already names the view -->
	{#if !narrow.current && !embedded}
		<AppHeader
			src={banner}
			icon="lucide:radar"
			title={t('Command center')}
			description={t('Metrics, activity, logs, audit, runs, AI transcripts, people and alerts across the workspace.')}
		/>
	{/if}
	<div class="contents" {@attach primaryTabAnchor('command-center')} {@attach tourAnchor('metrics', '[role="tab"][id$="-tab-metrics"][aria-selected="true"]')}>
	<Tabs
		value={active}
		level={1}
		on_value_change={(next) => {
			const picked = tabs.find((x) => x === next);
			if (picked !== undefined) go(tabPath(picked));
		}}
		class={embedded ? 'mt-3 min-h-0 flex-1 gap-3' : 'mt-4 min-h-0 flex-1 gap-3'}
		tabs={tabs.map((name) => ({ name, title: t(TITLES[name]), icon: ICONS[name], body }))}
	/>
	</div>
</Stack>
