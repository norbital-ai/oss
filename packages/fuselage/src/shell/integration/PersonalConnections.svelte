<!--
@component
Built-in Fuselage Shell route `/personal/connection/{channels,mcp,skills}`:
the signed-in staff member's personal connections strictly split into 3 tabs:
- `channels`: all permitted non-MCP personal integrations (`owner = actor.id && integration !== 'personal_mcp'`),
  omitting `messages` when `!offer.conversation` (so e.g. `google_calendar` works seamlessly)
- `mcp`: member's own `personal_mcp` servers (up to 20, gated on `AgentSettings.personal_mcp`),
  with Table → Representation Sheet (`tools` → Level-2 `tools/<name>`, `activity`, `settings`, `account`)
- `skills`: 3-tier personal skills (`system | external | custom`)
(Browser sign-ins moved to `/personal/settings/browser`.)
-->
<script lang="ts">
	import { Effect, Option, Predicate, Schema } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import {
		Button,
		confirm_action,
		EmptyState,
		Field,
		Form,
		Icon,
		Sheet,
		Table,
		Tabs,
		toast,
		type UiContext
	} from '@norbital-ai/ui';
	import { Grid, Inline, Stack } from '@norbital-ai/ui/layout';
	import type { InstanceState } from '@norbital-ai/host-api';
	import type { Json } from '../../decl/values.ts';
	import { ConnectionState, ConnectionStatus } from '../../decl/runtime/connection.ts';
	import IntegrationSetup from '../../page/IntegrationSetup.svelte';
	import type { ShellApi } from '../api-types.ts';
	import { chosenLocale } from '../i18n.ts';
	import type { ChannelPanel, McpPanel, PersonalConnectionRoute, ShellBoot } from '../nav.ts';
	import type { ShellFuselage, ShellPageContext } from '../runtime.ts';
	import SystemPage from '../SystemPage.svelte';
	import Skills from '../settings/Skills.svelte';
	import ConnectionDetails from './ConnectionDetails.svelte';
	import McpSettings from './McpSettings.svelte';
	import { connectionLabel, driverIcon, driverLabel, instanceMade } from './setup.ts';
	import type { IntegrationUi } from './setup.ts';
	import integrationsBanner from '../assets/banners/integrations.jpg';

	let {
		ctx,
		api,
		fuselage,
		workspace,
		sub,
		on_navigate,
		integration_uis,
		t
	}: {
		ctx: ShellPageContext;
		api: ShellApi;
		fuselage: ShellFuselage;
		workspace: ShellBoot['workspace'];
		sub: PersonalConnectionRoute;
		on_navigate: (href: string, replace?: boolean) => void;
		integration_uis?: { readonly [integration: string]: IntegrationUi } | undefined;
		t: (key: string) => string;
	} = $props();

	const me = $derived(ctx.actor?.kind === 'member' ? ctx.actor.id : null);
	const canPersonalMcp = $derived(ctx.personal_connections.includes('personal_mcp'));
	const nonMcpPersonalDefs = $derived(
		ctx.personal_connections.filter((name) => name !== 'personal_mcp')
	);
	const hasChannelsTab = $derived(nonMcpPersonalDefs.length > 0);
	const hasMcpTab = $derived(canPersonalMcp);
	const hasSkillsTab = $derived(workspace.skills === true);

	const activeTab = $derived<'channels' | 'mcp' | 'skills'>(
		sub.kind === 'root' ? (hasChannelsTab ? 'channels' : hasMcpTab ? 'mcp' : 'skills') : sub.kind
	);

	const offers = observe_once(() => ctx.integration_offers());
	const offerOf = (integration: string) =>
		offers.current?.find((item) => item.integration === integration);

	const accounts = $derived(
		me === null || ctx.ui.fuselage === undefined || ctx.catalog['sys_integration'] === undefined
			? null
			: ctx.ui.fuselage.query({
					sys_integration: {
						where: { owner: { eq: me } },
						fields: [
							'name',
							'integration',
							'owner',
							'active',
							'state',
							'status',
							'configuration',
							'import_start',
							'listen',
							'classifier',
							'revision'
						],
						order_by: 'name',
						limit: 100
					}
				})
	);

	const AccountRowSchema = Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		integration: Schema.String,
		owner: Schema.NullOr(Schema.String),
		active: Schema.Boolean,
		state: ConnectionState,
		status: Schema.NullOr(ConnectionStatus),
		configuration: Schema.Json,
		revision: Schema.Number
	});
	type AccountRow = typeof AccountRowSchema.Type;
	const isAccountRow = Schema.is(AccountRowSchema);

	const allRows = $derived<readonly AccountRow[]>(
		(accounts?.current?.['sys_integration']?.rows ?? []).filter(isAccountRow)
	);
	const channelRows = $derived(allRows.filter((r) => r.integration !== 'personal_mcp'));
	const mcpRows = $derived(allRows.filter((r) => r.integration === 'personal_mcp'));
	const installedChannelDefs = $derived(new Set(channelRows.map((r) => r.integration)));
	const unsetChannelDefs = $derived(
		nonMcpPersonalDefs.filter((name) => !installedChannelDefs.has(name))
	);

	const decodeServer = Schema.decodeUnknownOption(
		Schema.Struct({
			url: Schema.optionalKey(Schema.String),
			plugin: Schema.optionalKey(Schema.String)
		})
	);
	const personalMcpSummaries = $derived(
		mcpRows.flatMap(({ id, revision, name, configuration }) =>
			Option.toArray(decodeServer(configuration)).map((own) => ({ id, revision, name, ...own }))
		)
	);

	const addressOf = (configuration: Json): string => {
		const url = Predicate.isObject(configuration) ? configuration['url'] : undefined;
		return typeof url === 'string' ? url : '';
	};
	const pluginOf = (configuration: Json): string => {
		const plugin = Predicate.isObject(configuration) ? configuration['plugin'] : undefined;
		return typeof plugin === 'string' ? plugin : '';
	};

	const stateInfo = (state: ConnectionState, active: boolean) => {
		if (!active || state === 'paused')
			return { label: t('Paused'), cls: 'border-border bg-muted/40 text-muted-foreground' };
		if (state === 'connected')
			return {
				label: t('Connected'),
				cls: 'border-tone-success-border bg-tone-success-bg text-tone-success-text'
			};
		if (state === 'error')
			return {
				label: t('Needs attention'),
				cls: 'border-tone-destructive-border bg-tone-destructive-bg text-tone-destructive-text'
			};
		return {
			label: t('Not paired'),
			cls: 'border-tone-warning-border bg-tone-warning-bg text-tone-warning-text'
		};
	};

	const defTitle = (name: string) => {
		const offer = offerOf(name);
		if (offer?.title !== undefined && offer.title !== '') return t(offer.title);
		return connectionLabel(name, offer, t);
	};

	let creatingMcp = $state(false);

	const installPersonalChannel = (name: string) => {
		if (me === null) return;
		fork(
			fuselage
				.native_act({
					'sys_integration.create': [{ integration: name, name: defTitle(name), owner: me }]
				})
				.pipe(
					Effect.flatMap((outcome) =>
						instanceMade(outcome, t('This connection could not be made.'))
					),
					Effect.tap((id) =>
						Effect.sync(() =>
							on_navigate(`/personal/connection/channels/${encodeURIComponent(id)}/account`)
						)
					)
				),
			(cause) => toast.error(cause.message)
		);
	};

	const deletePersonalInstance = (row: AccountRow, returnTo: string) => {
		fork(
			confirm_action({
				title: t('Delete {name}?').replace('{name}', row.name),
				body: t('Its credentials, sync progress and messages are deleted with it.'),
				confirm_label: t('Delete'),
				cancel_label: t('Cancel'),
				destructive: true
			}).pipe(
				Effect.flatMap((confirmed) =>
					confirmed
						? fuselage
								.native_act({
									'sys_integration.delete': [{ target: { id: row.id, revision: row.revision } }]
								})
								.pipe(
									Effect.tap((outcome) =>
										Effect.sync(() => {
											if (outcome.kind === 'committed') on_navigate(returnTo);
										})
									)
								)
						: Effect.void
				)
			),
			(cause) => toast.error(cause.message)
		);
	};

	const disconnectPersonalInstance = (row: AccountRow, unpair: () => Effect.Effect<void>) => {
		fork(
			confirm_action({
				title: t('Disconnect {name}?').replace('{name}', row.name),
				body: t('This logs the account out and deletes its stored credentials.'),
				confirm_label: t('Disconnect'),
				cancel_label: t('Cancel'),
				destructive: true
			}).pipe(Effect.flatMap((confirmed) => (confirmed ? unpair() : Effect.void)))
		);
	};

	const openedChannelItem = $derived(sub.kind === 'channels' ? sub.item : undefined);
	const openedChannel = $derived(
		openedChannelItem === undefined
			? undefined
			: channelRows.find((r) => r.id === openedChannelItem.id)
	);
	const openedMcpItem = $derived(sub.kind === 'mcp' ? sub.item : undefined);
	const openedMcp = $derived(
		openedMcpItem === undefined ? undefined : mcpRows.find((r) => r.id === openedMcpItem.id)
	);

	const channelTableRows = $derived(
		channelRows.map((row) => {
			const offer = offerOf(row.integration);
			const drv = offer?.driver ?? row.integration;
			return {
				id: row.id,
				name: row.name,
				provider: driverLabel(drv, t),
				state: row.state,
				active: row.active,
				account: row.status?.state === 'connected' ? (row.status.account ?? '—') : '—'
			};
		})
	);
	const mcpTableRows = $derived(
		mcpRows.map((row) => ({
			id: row.id,
			name: row.name,
			address: addressOf(row.configuration),
			state: row.state,
			active: row.active,
			plugin: pluginOf(row.configuration) || '—'
		}))
	);
	const locale = $derived(chosenLocale(workspace.locale));
	const onStateChanged = (_state: InstanceState | undefined, _prev: InstanceState | undefined) => {
		// Reactive query updates automatically when host persists connection state.
	};
</script>

{#snippet statusCell({ row }: { row: { state: ConnectionState; active: boolean }; value: unknown })}
	{@const badge = stateInfo(row.state, row.active)}
	<span
		class="inline-flex items-center rounded-full border px-2 py-0.5 text-tiny font-medium {badge.cls}"
	>
		{badge.label}
	</span>
{/snippet}
{#snippet monoCell({ value }: { row: object; value: unknown })}
	<code class="font-mono text-xs">{String(value ?? '')}</code>
{/snippet}

{#snippet channelsTab()}
	<Stack gap="sm" size="fill" data-personal-channels>
		<Table
			{ctx}
			of={channelTableRows}
			key="personal-channels"
			chrome="integrated"
			on_open={(row) => on_navigate(`/personal/connection/channels/${encodeURIComponent(row.id)}`)}
			toolbar={{
				title: t('My channels & accounts'),
				description: t(
					'Your personal accounts synced for you alone. They never send messages on your behalf.'
				)
			}}
			columns={[
				{ field: 'name', label: t('Name') },
				{ field: 'provider', label: t('Service') },
				{ field: 'state', label: t('Status'), cell: statusCell },
				{ field: 'account', label: t('Account') },
				{ field: 'active', label: t('Active') }
			]}
		>
			{#snippet empty()}
				{#if channelTableRows.length === 0 && unsetChannelDefs.length > 0}
					<div class="flex h-full min-h-0 w-full flex-col overflow-y-auto px-4 py-6">
						<div class="m-auto flex w-full max-w-4xl flex-col gap-5">
							<EmptyState
								variant="inset"
								icon="link"
								title={t('No personal accounts connected')}
								hint={t('Choose an available account below to connect it.')}
							/>
							<div class="flex flex-col gap-2.5 border-t border-border/60 pt-4">
								<p class="text-overline">{t('Available to connect')}</p>
								<Grid minimum="card" gap="sm">
									{#each unsetChannelDefs as name (name)}
										{@const offer = offerOf(name)}
										<div
											class="flex min-w-0 items-start justify-between gap-3 overflow-hidden rounded-control border border-border bg-background px-3 py-2.5"
											data-available-connection={name}
										>
											<div class="flex min-w-0 flex-1 items-start gap-2.5">
												<span
													class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-control border border-border bg-card"
												>
													<Icon
														name={offer?.providers[0]?.icon ?? driverIcon(offer?.driver ?? name)}
														class="size-4"
													/>
												</span>
												<div class="min-w-0 flex-1">
													<p class="truncate text-xs font-medium text-foreground">
														{defTitle(name)}
													</p>
													{#if offer?.description}
														<p class="line-clamp-2 text-meta" title={t(offer.description)}>
															{t(offer.description)}
														</p>
													{/if}
												</div>
											</div>
											<Button
												variant="outline"
												class="h-7 shrink-0 self-center px-2.5 text-xs"
												onclick={() => installPersonalChannel(name)}
											>
												{t('Connect')}
											</Button>
										</div>
									{/each}
								</Grid>
							</div>
						</div>
					</div>
				{:else}
					<EmptyState
						variant="inset"
						icon="link"
						title={t('No personal accounts connected')}
						hint={unsetChannelDefs.length > 0
							? t('Choose an available account below to connect it.')
							: t('No personal accounts are configured for your role.')}
					/>
				{/if}
			{/snippet}
		</Table>

		{#if channelTableRows.length > 0 && unsetChannelDefs.length > 0}
			<Stack gap="xs" class="max-h-[40%] shrink-0 overflow-y-auto pr-0.5">
				<p class="text-overline">{t('Available to connect')}</p>
				<Grid minimum="card" gap="sm">
					{#each unsetChannelDefs as name (name)}
						{@const offer = offerOf(name)}
						<div
							class="flex min-w-0 items-start justify-between gap-3 overflow-hidden rounded-control border border-border bg-card px-3 py-2.5"
							data-available-connection={name}
						>
							<div class="flex min-w-0 flex-1 items-start gap-2.5">
								<span
									class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background"
								>
									<Icon
										name={offer?.providers[0]?.icon ?? driverIcon(offer?.driver ?? name)}
										class="size-4"
									/>
								</span>
								<div class="min-w-0 flex-1">
									<p class="truncate text-xs font-medium text-foreground">{defTitle(name)}</p>
									{#if offer?.description}
										<p class="line-clamp-2 text-meta" title={t(offer.description)}>
											{t(offer.description)}
										</p>
									{/if}
								</div>
							</div>
							<Button
								variant="outline"
								class="h-7 shrink-0 self-center px-2.5 text-xs"
								onclick={() => installPersonalChannel(name)}
							>
								{t('Connect')}
							</Button>
						</div>
					{/each}
				</Grid>
			</Stack>
		{/if}
	</Stack>
{/snippet}

{#snippet mcpTab()}
	<Stack gap="sm" size="fill" data-personal-mcp>
		<Table
			{ctx}
			of={mcpTableRows}
			key="personal-mcp"
			chrome="integrated"
			on_open={(row) => on_navigate(`/personal/connection/mcp/${encodeURIComponent(row.id)}`)}
			toolbar={{
				title: t('My MCP servers'),
				description: t(
					'Personal tool servers used exclusively in your own interactive Norbius sessions.'
				),
				...(canPersonalMcp && me !== null ? { new: () => (creatingMcp = true) } : {})
			}}
			columns={[
				{ field: 'name', label: t('Name') },
				{ field: 'address', label: t('Server address'), cell: monoCell },
				{ field: 'state', label: t('Status'), cell: statusCell },
				{ field: 'plugin', label: t('Plugin') },
				{ field: 'active', label: t('Active') }
			]}
		>
			{#snippet empty()}
				<EmptyState
					variant="inset"
					icon="link"
					title={t('No personal MCP servers yet')}
					hint={canPersonalMcp
						? t('Add a server by its address for your own interactive Norbius sessions.')
						: t('Personal MCP servers are currently disabled by your workspace administrator.')}
				>
					{#if canPersonalMcp && me !== null}
						<Button variant="outline" onclick={() => (creatingMcp = true)}>
							<Icon name="lucide:plus" class="size-4" />{t('Add MCP server')}
						</Button>
					{/if}
				</EmptyState>
			{/snippet}
		</Table>
	</Stack>
{/snippet}

{#snippet skillsTab()}
	<Skills
		{ctx}
		{api}
		{fuselage}
		{t}
		scope="personal"
		at={sub.kind === 'skills' ? sub.at : undefined}
		{on_navigate}
		can_personal_mcp={canPersonalMcp}
		actor_id={me}
		mcp_servers={personalMcpSummaries}
		{locale}
	/>
{/snippet}

<SystemPage
	name="personal-connections"
	title={t('My connections')}
	icon="concept:integrations"
	banner={integrationsBanner}
	description={t('Your personal accounts, MCP servers and skills for Norbius.')}
	bounded
>
	<Tabs
		class="min-h-0 flex-1"
		value={activeTab}
		on_value_change={(next) =>
			on_navigate(
				next === 'skills' ? '/personal/connection/skills/system' : `/personal/connection/${next}`
			)}
		tabs={[
			...(hasChannelsTab || channelRows.length > 0
				? [
						{
							name: 'channels',
							title: t('Channels'),
							icon: 'lucide:messages-square',
							body: channelsTab
						}
					]
				: []),
			...(hasMcpTab || mcpRows.length > 0
				? [{ name: 'mcp', title: t('MCP'), icon: 'lucide:plug-zap', body: mcpTab }]
				: []),
			...(hasSkillsTab
				? [{ name: 'skills', title: t('Skills'), icon: 'lucide:package', body: skillsTab }]
				: [])
		]}
	/>
</SystemPage>

<!-- Representation Sheet for Personal Channel / Non-MCP Account -->
<Sheet
	open={openedChannel !== undefined}
	on_open_change={(next) => {
		if (!next && openedChannel !== undefined) on_navigate('/personal/connection/channels');
	}}
	title={openedChannel?.name ?? t('Connection')}
	memory="personal-channel"
>
	{#if openedChannel !== undefined}
		{@const row = openedChannel}
		{@const offer = offerOf(row.integration)}
		<IntegrationSetup
			client={ctx.integration(row.id)}
			on_state_change={onStateChanged}
			{t}
			{locale}
		>
			{#snippet children(source)}
				<ConnectionDetails
					{source}
					{...source.status?.state === 'connected'
						? { disconnect: () => disconnectPersonalInstance(row, source.unpair) }
						: {}}
					uninstall={() => deletePersonalInstance(row, '/personal/connection/channels')}
					{ctx}
					page={ctx}
					connection={row}
					driver={offer?.driver ?? row.integration}
					scope="personal"
					configuration={offer?.configuration}
					configuration_value={row.configuration}
					revision={row.revision}
					conversation={offer?.conversation === true}
					providers={offer?.providers ?? []}
					client={ctx.integration(row.id)}
					activity={{
						log: ctx.logs.list,
						sync: { health: (id) => ctx.integration_sync_health(id) }
					}}
					ui={integration_uis?.[row.integration] ?? ctx.integration_ui(row.integration)}
					can_edit
					teams={[]}
					members={[]}
					panel={openedChannelItem?.panel}
					on_panel={(segment) =>
						on_navigate(`/personal/connection/channels/${encodeURIComponent(row.id)}/${segment}`)}
					translate={(key) => ctx.t(key)}
					{t}
					{locale}
				/>
			{/snippet}
		</IntegrationSetup>
	{/if}
</Sheet>

<!-- Representation Sheet for Personal MCP Server -->
<Sheet
	open={openedMcp !== undefined}
	on_open_change={(next) => {
		if (!next && openedMcp !== undefined) on_navigate('/personal/connection/mcp');
	}}
	title={openedMcp?.name ?? t('MCP server')}
	memory="personal-mcp"
>
	{#if openedMcp !== undefined}
		{@const row = openedMcp}
		{@const offer = offerOf('personal_mcp')}
		<IntegrationSetup
			client={ctx.integration(row.id)}
			on_state_change={onStateChanged}
			{t}
			{locale}
		>
			{#snippet children(source)}
				<ConnectionDetails
					{source}
					{...source.status?.state === 'connected'
						? { disconnect: () => disconnectPersonalInstance(row, source.unpair) }
						: {}}
					uninstall={() => deletePersonalInstance(row, '/personal/connection/mcp')}
					{ctx}
					page={ctx}
					connection={row}
					driver="mcp"
					scope="personal"
					configuration={offer?.configuration}
					configuration_value={row.configuration}
					revision={row.revision}
					conversation={false}
					providers={offer?.providers ?? []}
					client={ctx.integration(row.id)}
					activity={{ log: ctx.logs.list }}
					can_edit
					teams={[]}
					members={[]}
					panel={openedMcpItem?.panel}
					on_panel={(segment) =>
						on_navigate(`/personal/connection/mcp/${encodeURIComponent(row.id)}/${segment}`)}
					translate={(key) => ctx.t(key)}
					{t}
					{locale}
				/>
			{/snippet}
		</IntegrationSetup>
	{/if}
</Sheet>

<!-- New Personal MCP Server Sheet -->
<Sheet
	open={creatingMcp && me !== null}
	on_open_change={(next) => {
		if (!next) creatingMcp = false;
	}}
	title={t('Add MCP server')}
	memory="personal-mcp-create"
>
	{#if creatingMcp && me !== null}
		<Form
			{ctx}
			of="sys_integration"
			mode="create"
			values={{ integration: 'personal_mcp', owner: me }}
			submit={t('Add MCP server')}
			on_outcome={(outcome) => {
				if (outcome.kind !== 'committed') return;
				const record = outcome.records.find((r) => r.model === 'sys_integration');
				creatingMcp = false;
				if (record !== undefined) {
					on_navigate(`/personal/connection/mcp/${encodeURIComponent(record.id)}/account`);
				}
			}}
		>
			<Field {ctx} name="name" label={t('Name')} />
			<Field {ctx} name="configuration" label="">
				{#snippet editor(field)}
					<McpSettings client={null} scope="personal" show_tools={false} {field} {t} />
				{/snippet}
			</Field>
		</Form>
	{/if}
</Sheet>
