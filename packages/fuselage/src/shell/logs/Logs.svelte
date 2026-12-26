<!-- The command center's log: every line the workspace wrote, narrowed by who made it (one connection, one person, one
automation), by the days it was written, by what went wrong, or by its words. -->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Checkbox, Combobox, SegmentedControl, ToolbarSearch, type UiContext } from '@norbital-ai/ui';
	import { Debounced } from '@norbital-ai/ui/behaviors';
	import { Cluster } from '@norbital-ai/ui/layout';
	import { observe_once } from '@norbital-ai/ui/effect';
	import type { LogMaker } from '@norbital-ai/host-api';
	import type { LogsRead } from '../../decl/workspace-client.ts';
	import type { ShellApi } from '../api-types.ts';
	import LogDays from './LogDays.svelte';
	import LogFeed from './LogFeed.svelte';
	import { automation_name } from './phrase.ts';

	let {
		ctx,
		api,
		automations,
		on_run,
		locale,
		t
	}: {
		ctx: UiContext;
		api: Pick<ShellApi, 'logs' | 'settings'>;
		automations: readonly string[];
		on_run: (run: string) => void;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const MAKERS: readonly { readonly value: LogMaker; readonly label: string }[] = [
		{ value: 'person', label: 'People' },
		{ value: 'connection', label: 'Connections' },
		{ value: 'automation', label: 'Automations' },
		{ value: 'assistant', label: 'Norbius' },
		{ value: 'envoy', label: 'Envoys' },
		{ value: 'visitor', label: 'Visitors' },
		{ value: 'api_key', label: 'API keys' },
		{ value: 'workspace', label: 'The workspace itself' }
	];
	let by = $state<LogMaker | null>(null);
	/** The one person, connection, automation or envoy, of the maker chosen. */
	let one = $state<string | null>(null);
	let shown = $state<'all' | 'problems'>('all');
	let technical = $state(false);
	let text = $state('');
	let days = $state.raw<Pick<LogsRead, 'since' | 'until'>>({});
	const words = new Debounced(() => text.trim(), 300);
	onDestroy(words.cancel);

	const settings = observe_once(() => api.settings());
	const memberName = (id: string | null) => {
		const member = settings.current?.members.find((m) => m.id === id);
		return member?.name || member?.email || member?.phone || '';
	};
	const choices = $derived.by((): { readonly key: 'person' | 'connection' | 'automation' | 'envoy'; readonly all: string; readonly options: readonly { value: string; label: string }[] } | null => {
		switch (by) {
			// whoever the assistant or an envoy works for is a person too
			case 'person':
			case 'assistant':
				return {
					key: 'person',
					all: 'Everyone',
					options: (settings.current?.members ?? []).map(({ id }) => ({ value: id, label: memberName(id) || id }))
				};
			case 'connection':
				return {
					key: 'connection',
					all: 'All connections',
					options: (settings.current?.instances ?? []).map(({ id, name, owner }) => ({
						value: id,
						label: owner === null ? name : `${name} · ${memberName(owner)}`
					}))
				};
			case 'automation':
				return {
					key: 'automation',
					all: 'All automations',
					options: automations.map((name) => ({ value: name, label: automation_name(t, name) }))
				};
			case 'envoy':
				return {
					key: 'envoy',
					all: 'All envoys',
					options: (settings.current?.envoys ?? []).map(({ id, name }) => ({ value: id, label: name }))
				};
			default:
				return null;
		}
	});
	const query = $derived({
		...days,
		...(by === null ? {} : { by }),
		...(one === null || choices === null ? {} : { [choices.key]: one }),
		...(words.current === '' ? {} : { text: words.current })
	});
	const narrowed = $derived(shown === 'problems' || Object.keys(query).length > 0);
</script>

<div class="flex min-h-0 min-w-0 flex-1 flex-col gap-3" data-logs>
	<Cluster>
		<ToolbarSearch bind:value={text} label={t('Search the log')} />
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
		<Combobox
			class="w-44"
			searchable={false}
			clearable
			placeholder={t('Made by anyone')}
			aria-label={t('Made by')}
			options={MAKERS.map(({ value, label: name }) => ({ value, label: t(name) }))}
			value={by}
			on_change={(value) => {
				by = value;
				one = null;
			}}
		/>
		{#if choices !== null}
			<Combobox
				class="w-56"
				searchable
				clearable
				placeholder={t(choices.all)}
				aria-label={t(choices.all)}
				options={choices.options}
				value={one}
				on_change={(value) => {
					one = value;
				}}
			/>
		{/if}
		<label class="flex items-center gap-2 text-xs text-muted-foreground">
			<Checkbox bind:checked={technical} />{t('Technical lines')}
		</label>
	</Cluster>
	<LogFeed
		{ctx}
		read={api.logs.list}
		{query}
		problems={shown === 'problems'}
		{technical}
		{on_run}
		empty={narrowed
			? { title: t('No lines match'), hint: t('Try other days or other words.') }
			: {
					title: t('Nothing yet'),
					hint: t('What people, automations, connections and Norbius do is written here as it happens.')
				}}
		{locale}
		{t}
	/>
</div>
