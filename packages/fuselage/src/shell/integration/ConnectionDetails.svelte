<!--
	A connection's inside, the same for every integration: Activity (what it did, what needs attention), Settings (its
	name, whether it is on, what it does), the definition's own tabs, Messages where it carries conversations, and Account
	(what it is signed in with, and ending that). A definition adds its own settings or tabs with files (`IntegrationUi`); it never redraws these.
-->
<script lang="ts">
	import { Option, Schema } from 'effect';
	import {
		Button,
		Field,
		Form,
		Spinner,
		Tabs,
		type FieldEditor,
		type TabItem,
		type UiContext
	} from '@norbital-ai/ui';
	import { Grid, Stack } from '@norbital-ai/ui/layout';
	import type { Fields } from '@norbital-ai/store/kind';
	import {
		ImportStart as ImportStartSchema,
		type ImportStartInput,
		type ProviderChoice
	} from '@norbital-ai/host-api';
	import type { Json } from '../../decl/values.ts';
	import type { ChannelPanel, IntegrationPanel, McpPanel } from '../nav.ts';
	import type { IntegrationClient } from '../../page/integrations.ts';
	import { classifierConfigOf, listeningScopeOf } from '../../engine/integrations/scope.ts';
	import ClassifierEditor from './ClassifierEditor.svelte';
	import ConfigurationFields from './ConfigurationFields.svelte';
	import ConnectionActivity, { type ActivitySource } from './ConnectionActivity.svelte';
	import ConnectionHistory from './ConnectionHistory.svelte';
	import ImportStart from './ImportStart.svelte';
	import ListeningScopeEditor from './ListeningScopeEditor.svelte';
	import McpSettings from './McpSettings.svelte';
	import McpToolsPanel from './McpToolsPanel.svelte';
	import Setup from './Setup.svelte';
	import { importStartDraft, toImportStart } from './import-start.ts';
	import type { ConnectionContext, ConnectionDetailsProps, IntegrationUi } from './setup.ts';

	let {
		ctx,
		page,
		connection,
		driver,
		scope = 'workspace',
		configuration = {},
		configuration_value = undefined,
		revision = undefined,
		conversation = false,
		providers = [],
		client,
		activity,
		ui,
		can_edit,
		shared_with = [],
		teams,
		members,
		policies = [],
		on_inspect_policy = undefined,
		panel = undefined,
		on_panel = undefined,
		source,
		disconnect,
		uninstall,
		on_saved,
		translate,
		locale,
		t
	}: ConnectionDetailsProps & {
		ctx: UiContext;
		/** What the definition's own settings and tabs are given. */
		page: ConnectionContext;
		connection: { readonly id: string; readonly integration: string; readonly name: string };
		driver: string;
		scope?: 'workspace' | 'personal';
		configuration?: Fields | undefined;
		configuration_value?: Json | undefined;
		revision?: number | undefined;
		conversation?: boolean;
		providers?: readonly ProviderChoice[];
		client: IntegrationClient;
		activity: ActivitySource;
		ui?: IntegrationUi | undefined;
		can_edit: boolean;
		/** The envoys that answer on it. */
		shared_with?: readonly string[];
		teams: readonly { readonly id: string; readonly name: string }[];
		members: readonly {
			readonly id: string;
			readonly name: string | null;
			readonly email: string | null;
			readonly phone: string | null;
		}[];
		/** The workspace's policies, for a connection whose use is granted by policy (a workspace MCP server). */
		policies?: readonly string[];
		on_inspect_policy?: ((policy: string) => void) | undefined;
		/** Active panel parsed from the canonical URL, if URL-controlled. */
		panel?: IntegrationPanel | ChannelPanel | McpPanel | undefined;
		/** Navigates to a panel segment (`activity`, `settings`, `account`, `messages`, `tools`, `tools/<name>`, `view/<name>`). */
		on_panel?: ((segment: string) => void) | undefined;
		on_saved?: (() => void) | undefined;
		/** The workspace's own messages: field labels, the definition's tab titles. */
		translate: (key: string) => string;
		locale: string;
		t: (key: string) => string;
	} = $props();

	const importProvider = $derived(
		(source.status?.providers ?? providers).find((provider) => provider.import_start !== undefined)
	);
	/** A definition's tab keeps its own name apart from the standard ones. */
	const VIEW = 'view:';
	/** An import start being typed, held so a half-written date does not snap back. */
	let importDraft = $state.raw<ImportStartInput | null>(null);
	const storedImportStart = (value: unknown) =>
		Option.getOrNull(Schema.decodeUnknownOption(ImportStartSchema)(value));

	const isMcp = $derived(driver === 'mcp');
	const defaultTab = $derived(
		isMcp ? (source.status?.state === 'connected' ? 'tools' : 'account') : 'activity'
	);
	let localTab = $state<string | null>(null);
	let localTool = $state<string | null>(null);

	const activeTab = $derived.by(() => {
		if (panel !== undefined) {
			return panel.kind === 'view' ? `${VIEW}${panel.name}` : panel.kind;
		}
		return localTab ?? defaultTab;
	});
	const activeTool = $derived(
		panel !== undefined ? (panel.kind === 'tools' ? (panel.tool ?? null) : null) : localTool
	);
	const handleTabChange = (next: string) => {
		localTab = next;
		localTool = null;
		if (on_panel !== undefined) {
			on_panel(
				next.startsWith(VIEW) ? `view/${encodeURIComponent(next.slice(VIEW.length))}` : next
			);
		}
	};
	const handleSelectTool = (tool: string | null) => {
		localTool = tool;
		if (on_panel !== undefined) {
			on_panel(tool === null ? 'tools' : `tools/${encodeURIComponent(tool)}`);
		}
	};
</script>

{#snippet toolsTab()}
	<div class="flex h-[28rem] max-h-[65dvh] min-h-0 flex-col">
		<McpToolsPanel
			{ctx}
			{page}
			{connection}
			{revision}
			{configuration_value}
			{client}
			connected={source.status?.state === 'connected'}
			{can_edit}
			selected_tool={activeTool}
			on_select_tool={handleSelectTool}
			{on_saved}
			{t}
		/>
	</div>
{/snippet}

{#snippet activityTab()}
	<!-- a log is read in a window of its own, however long it grows -->
	<div class="h-[26rem] max-h-[60dvh]">
		<ConnectionActivity
			{ctx}
			instance={connection.id}
			source={activity}
			{locale}
			t={(key) => (translate(key) === key ? t(key) : translate(key))}
		/>
	</div>
{/snippet}
{#snippet importStartEditor(field: FieldEditor)}
	{#if importProvider !== undefined}
		<ImportStart
			provider={importProvider}
			heading={false}
			value={importDraft ?? importStartDraft(storedImportStart(field.value), importProvider)}
			on_change={(next) => {
				importDraft = next;
				const resolved = toImportStart(next, importProvider);
				if (resolved !== null) field.on_change(resolved.kind === 'all' ? null : resolved);
			}}
			busy={field.disabled}
			{t}
			{locale}
		/>
	{/if}
{/snippet}
{#snippet configurationEditor(field: FieldEditor)}
	{#if isMcp}
		<McpSettings
			{client}
			connected={source.status?.state === 'connected'}
			{scope}
			show_tools={false}
			{policies}
			{on_inspect_policy}
			{field}
			{t}
		/>
	{:else}
		<ConfigurationFields
			{ctx}
			{page}
			connection={connection.id}
			integration={connection.integration}
			fields={configuration}
			settings={ui?.settings}
			{field}
			{t}
			{translate}
		/>
	{/if}
{/snippet}
{#snippet listenEditor(field: FieldEditor)}
	<ListeningScopeEditor
		{driver}
		instance={connection.id}
		{client}
		value={listeningScopeOf(field.value)}
		on_change={(next) => field.on_change(next)}
		{teams}
		{members}
		disabled={field.disabled}
		{t}
	/>
{/snippet}
{#snippet classifierEditor(field: FieldEditor)}
	<ClassifierEditor
		value={classifierConfigOf(field.value)}
		on_change={(next) => field.on_change(next)}
		disabled={field.disabled}
		{t}
	/>
{/snippet}
{#snippet settingsTab()}
	<div class="flex h-full min-h-0 min-w-0 flex-col gap-3">
		{#if shared_with.length > 0}
			<p class="text-meta">
				{t('Shared with envoys: {names}').replace('{names}', shared_with.join(', '))}
			</p>
		{/if}
		<Form
			{ctx}
			of="sys_integration"
			mode="update"
			id={connection.id}
			readonly={!can_edit}
			submit={t('Save')}
			on_outcome={(outcome) => {
				if (outcome.kind === 'committed') importDraft = null;
				on_saved?.();
			}}
			on_reset={() => (importDraft = null)}
		>
			<Stack gap="lg">
				<Grid minimum="compact" gap="md">
					<Field {ctx} name="name" label={t('Name')} />
					<Field {ctx} name="active" label={t('Turned on')} />
				</Grid>
				{#if importProvider !== undefined}
					<Field {ctx} name="import_start" label={t('Import start')} editor={importStartEditor} />
				{/if}
				{#if Object.keys(configuration).length > 0}
					<!-- its fields stand as the connection's own, beside its name: one label each -->
					<Field {ctx} name="configuration" label="" editor={configurationEditor} />
				{/if}
				{#if conversation}
					<Field {ctx} name="listen" label={t('Listening scope')} editor={listenEditor} />
					<Field {ctx} name="classifier" label={t('What gets through')} editor={classifierEditor} />
				{/if}
				{#if conversation && scope === 'workspace'}
					<!-- offers the account to members as a notification channel; each switches it on for themself -->
					<Field
						{ctx}
						name="notifies"
						label={t('Use for notifications')}
						help={t(
							'Members may have their notifications sent on this account. Each member, or an administrator for them, switches it on.'
						)}
					/>
				{/if}
			</Stack>
		</Form>
	</div>
{/snippet}
{#snippet accountTab()}
	<div class="flex min-w-0 flex-col gap-5">
		<Setup {...source} {ui} controls={false} />
		{#if disconnect !== undefined || uninstall !== undefined}
			<div class="flex flex-wrap gap-2 border-t border-border/60 pt-3">
				{#if disconnect !== undefined}
					<Button variant="ghost" class="text-destructive" data-disconnect onclick={disconnect}
						>{t('Disconnect')}</Button
					>
				{/if}
				{#if uninstall !== undefined}
					<Button variant="ghost" class="text-destructive" data-uninstall onclick={uninstall}
						>{t('Delete connection')}</Button
					>
				{/if}
			</div>
		{/if}
	</div>
{/snippet}
{#snippet messagesTab()}
	<div class="flex h-[26rem] max-h-[60dvh] min-h-0 flex-col">
		<ConnectionHistory
			{ctx}
			{driver}
			instance={connection.id}
			load={(before) => client.messages(before)}
			{locale}
			{t}
		/>
	</div>
{/snippet}

{#snippet own({ name }: TabItem)}
	{#await ui?.views?.[name.slice(VIEW.length)]?.()}
		<p
			role="status"
			aria-busy="true"
			class="inline-flex items-center gap-2 text-sm text-muted-foreground"
		>
			<Spinner class="size-4" />{t('Loading…')}
		</p>
	{:then module}
		{#if module !== undefined}
			<div class="h-full overflow-y-auto">
				<module.default ctx={page} connection={connection.id} />
			</div>
		{/if}
	{:catch cause}
		<p role="alert" class="text-sm text-destructive">
			{cause instanceof Error ? cause.message : String(cause)}
		</p>
	{/await}
{/snippet}

<!-- as tall as what it shows: the page is the one scroll, and every edge inside the card lines up with the card's own -->
<Tabs
	class="h-auto"
	value={activeTab}
	on_value_change={handleTabChange}
	tabs={[
		...(isMcp ? [{ name: 'tools', title: t('Tools'), icon: 'lucide:wrench', body: toolsTab }] : []),
		{ name: 'activity', title: t('Activity'), icon: 'lucide:activity', body: activityTab },
		{
			name: 'settings',
			title: t('Settings'),
			icon: 'lucide:settings-2',
			body: settingsTab,
			keep_alive: true
		},
		...Object.keys(ui?.views ?? {}).map((name) => ({
			name: `${VIEW}${name}`,
			title: translate(`integrations.${connection.integration}.views.${name}`),
			body: own
		})),
		...(conversation
			? [
					{
						name: 'messages',
						title: t('Messages'),
						icon: 'lucide:messages-square',
						body: messagesTab
					}
				]
			: []),
		{ name: 'account', title: t('Account'), icon: 'lucide:key-round', body: accountTab }
	]}
/>
