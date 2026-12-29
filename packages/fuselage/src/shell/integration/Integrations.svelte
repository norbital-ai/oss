<!--
	One tab of Workspace Connections (`/workspace/connection/{integrations,channels,mcp,envoys}`):
	uniform Table → Representation Sheet pattern for integrations, channels, and MCP servers
	(or delegates to `Envoys.svelte` when `show === 'envoys'`).
-->
<script lang="ts">
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { Effect, Predicate } from 'effect';
	import type { Value } from '@norbital-ai/store/kind';
	import type { InstanceState } from '@norbital-ai/host-api';
	import { create_radio_group, watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		confirm_action,
		EmptyState,
		Field,
		Form,
		Icon,
		Sheet,
		Spinner,
		Table,
		toast,
		type UiContext
	} from '@norbital-ai/ui';
	import { Grid, Inline, Stack } from '@norbital-ai/ui/layout';
	import IntegrationSetup from '../../page/IntegrationSetup.svelte';
	import type { ConnectionState } from '../../decl/runtime/connection.ts';
	import type { ActivitySource } from './ConnectionActivity.svelte';
	import ConfigurationFields from './ConfigurationFields.svelte';
	import ConnectionDetails from './ConnectionDetails.svelte';
	import McpSettings from './McpSettings.svelte';
	import {
		connectionKind,
		connectionLabel,
		driverIcon,
		driverLabel,
		instanceMade,
		workspaceChoice,
		workspaceConnection,
		type ConnectionKind,
		type IntegrationUi
	} from './setup.ts';
	import type { Json } from '../../decl/values.ts';
	import type { ChannelPanel, EnvoyPanel, IntegrationPanel, McpPanel } from '../nav.ts';
	import type { Settings } from '../settings/data.ts';
	import { page_context, type ShellFuselage } from '../runtime.ts';
	import type { ShellApi } from '../api-types.ts';
	import Envoys from './Envoys.svelte';
	import type { SystemUiIntent } from '../../protocol/system-ui.ts';

	let {
		ctx,
		api,
		fuselage,
		t,
		settings,
		locale,
		integration_uis,
		reload,
		show,
		item = undefined,
		base_path = undefined,
		on_navigate = undefined,
		on_inspect_policy = undefined,
		configuration = null
	}: {
		ctx: UiContext;
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		settings: Settings;
		locale: string;
		/** What each integration draws of its own (`IntegrationUi`), by definition. */
		integration_uis?: { readonly [integration: string]: IntegrationUi } | undefined;
		/** Re-reads the settings after a write. */
		reload: () => Effect.Effect<void>;
		/** The kind of connection this tab lists, or the envoys. */
		show: ConnectionKind | 'envoys';
		/** Deep-linked item & panel from the canonical URL. */
		item?:
			| {
					readonly id: string;
					readonly panel?: IntegrationPanel | ChannelPanel | McpPanel | EnvoyPanel;
			  }
			| undefined;
		base_path?: string | undefined;
		on_navigate?: ((href: string, replace?: boolean) => void) | undefined;
		on_inspect_policy?: ((policy: string) => void) | undefined;
		configuration?: SystemUiIntent | null;
	} = $props();

	type Instance = Settings['instances'][number];
	type Definition = Settings['integrations'][number];
	const definition = (name: Value | undefined): Definition | undefined =>
		settings.integrations.find((d) => d.name === name);
	const boundEnvoysOf = (instanceId: string) =>
		settings.envoy_channels
			.filter((ec) => ec.integration === instanceId)
			.map((ec) => settings.envoys.find((e) => e.id === ec.envoy))
			.filter((e): e is NonNullable<typeof e> => e !== undefined);

	/** Every workspace-owned connection (`owner === null`) matching this tab's kind. */
	const workspaceInstances = $derived(
		settings.instances.filter(
			(i) => workspaceConnection(i) && connectionKind(definition(i.integration)) === show
		)
	);
	/** What this tab can add, the workspace's own definitions first. */
	const workspaceDefinitions = $derived(
		settings.integrations
			.filter((d) => workspaceChoice(d) && connectionKind(d) === show)
			.toSorted(
				(a, b) =>
					Number(b.custom === true) - Number(a.custom === true) || a.name.localeCompare(b.name)
			)
	);
	const memberChoices = $derived(
		settings.members
			.filter((m): m is typeof m & { id: string } => typeof m['id'] === 'string')
			.map((m) => ({
				id: m['id'],
				name: typeof m['name'] === 'string' ? m['name'] : null,
				email: typeof m['email'] === 'string' ? m['email'] : null,
				phone: typeof m['phone'] === 'string' ? m['phone'] : null
			}))
	);
	const installedDefinitions = $derived(new Set(workspaceInstances.map((i) => i.integration)));

	const TABS = {
		channel: {
			title: 'Channels',
			hint: 'Messaging accounts and mailboxes for this workspace. Connect a channel before binding it to an envoy.',
			add: 'Add channel',
			none: 'No channels yet',
			none_hint:
				'Connect a messaging account or shared mailbox so incoming messages can reach this workspace.'
		},
		integration: {
			title: 'Integrations',
			hint: 'External systems declared in this workspace’s source for syncing and automation.',
			add: 'Add integration',
			none: 'No integrations yet',
			none_hint:
				'Connect an integration declared in this workspace’s source to sync records and trigger automations.'
		},
		mcp: {
			title: 'MCP servers',
			hint: 'Shared tool servers Norbius can use for permitted workspace policies.',
			add: 'Add MCP server',
			none: 'No MCP servers yet',
			none_hint:
				'Add a server by its address. Norbius is offered its tools once you have looked at them.'
		}
	} as const;
	const tab = $derived(show === 'envoys' ? null : TABS[show]);

	const unset = $derived(
		show === 'mcp' ? [] : workspaceDefinitions.filter((d) => !installedDefinitions.has(d.name))
	);
	const configProp = (configuration: Json, key: string): Json | undefined =>
		Predicate.isObject(configuration) ? configuration[key] : undefined;
	const addressOf = (configuration: Json): string => {
		const url = configProp(configuration, 'url');
		return typeof url === 'string' ? url : '';
	};
	const pluginOf = (configuration: Json): string => {
		const plugin = configProp(configuration, 'plugin');
		return typeof plugin === 'string' ? plugin : '';
	};
	const policiesOf = (configuration: Json): readonly string[] => {
		const list = configProp(configuration, 'policies');
		return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : [];
	};
	const defTitle = (def: Definition) =>
		def.title ? t(def.title) : connectionLabel(def.name, def, t);
	const hasRequiredConfig = (def: Definition) =>
		Object.values(def.configuration).some(
			(field) => field.optional !== true && field.default === undefined
		);

	// ── Navigation / Sheet state ──
	type CreateStatus =
		| { readonly status: 'idle' }
		| { readonly status: 'submitting' }
		| { readonly status: 'failed'; readonly message: string };
	type CreateView =
		| null
		| { readonly kind: 'pick' }
		| { readonly kind: 'configure'; readonly definition: string; readonly request: CreateStatus };
	let createView = $state<CreateView>(null);
	let localOpenId = $state<string | null>(null);
	const openId = $derived(
		on_navigate !== undefined && base_path !== undefined ? (item?.id ?? null) : localOpenId
	);
	const toConnectionPanel = (
		panel: IntegrationPanel | ChannelPanel | McpPanel | EnvoyPanel | undefined
	): IntegrationPanel | ChannelPanel | McpPanel | undefined => {
		if (panel === undefined) return undefined;
		switch (panel.kind) {
			case 'activity':
			case 'settings':
			case 'account':
				return { kind: panel.kind };
			case 'view':
				return { kind: 'view', name: panel.name };
			case 'messages':
				return { kind: 'messages' };
			case 'tools':
				return panel.tool === undefined ? { kind: 'tools' } : { kind: 'tools', tool: panel.tool };
			default:
				return undefined;
		}
	};
	const toEnvoyPanel = (
		panel: IntegrationPanel | ChannelPanel | McpPanel | EnvoyPanel | undefined
	): EnvoyPanel | undefined => {
		if (panel === undefined) return undefined;
		switch (panel.kind) {
			case 'overview':
			case 'channels':
			case 'activity':
				return { kind: panel.kind };
			case 'sessions':
				return panel.session === undefined
					? { kind: 'sessions' }
					: { kind: 'sessions', session: panel.session };
			default:
				return undefined;
		}
	};
	const openPanel = $derived(toConnectionPanel(item?.panel));
	const goInstance = (id: string | null, panelSegment?: string) => {
		if (on_navigate !== undefined && base_path !== undefined) {
			on_navigate(
				id === null
					? base_path
					: panelSegment === undefined
						? `${base_path}/${encodeURIComponent(id)}`
						: `${base_path}/${encodeURIComponent(id)}/${panelSegment}`
			);
		} else {
			localOpenId = id;
		}
	};

	let pickedNewDef = $state<string | undefined>(undefined);
	type Filled = {
		readonly name?: string;
		readonly configuration?: { readonly [key: string]: Json };
	};
	let filled = $state.raw<Filled>({});
	const chosenNewDef = $derived(pickedNewDef ?? workspaceDefinitions[0]?.name);
	const newDefRadio = create_radio_group({
		items: () => workspaceDefinitions.map((d) => d.name),
		value: () => chosenNewDef,
		orientation: 'both',
		on_change: (next) => {
			pickedNewDef = next;
		}
	});
	const new_definition = $derived.by(() => {
		if (createView?.kind !== 'configure') return undefined;
		const defName = createView.definition;
		return workspaceDefinitions.find((d) => d.name === defName);
	});
	const create_busy = $derived(
		createView?.kind === 'configure' && createView.request.status === 'submitting'
	);
	const create_error = $derived(
		createView?.kind === 'configure' && createView.request.status === 'failed'
			? createView.request.message
			: null
	);

	const add = () => {
		const [only, ...more] = workspaceDefinitions;
		pickedNewDef = undefined;
		filled = {};
		createView =
			only !== undefined && more.length === 0
				? { kind: 'configure', definition: only.name, request: { status: 'idle' } }
				: { kind: 'pick' };
	};

	const create_connection =
		(integration: string) => (input: { name: string; configuration?: Json }) =>
			Effect.suspend(() => {
				createView = {
					kind: 'configure',
					definition: integration,
					request: { status: 'submitting' }
				};
				return fuselage
					.native_act({
						'sys_integration.create': [
							{
								integration,
								name: input.name,
								...(input.configuration === undefined ? {} : { configuration: input.configuration })
							}
						]
					})
					.pipe(
						Effect.flatMap((outcome) =>
							instanceMade(outcome, t('This connection could not be made.'))
						),
						Effect.tap((id) =>
							Effect.sync(() => {
								createView = null;
								goInstance(id, 'account');
							})
						),
						Effect.andThen(reload()),
						Effect.catch((cause) =>
							Effect.sync(() => {
								createView = {
									kind: 'configure',
									definition: integration,
									request: { status: 'failed', message: cause.message }
								};
							})
						)
					);
			});

	const installDefinition = (def: Definition) => {
		if (hasRequiredConfig(def)) {
			createView = { kind: 'configure', definition: def.name, request: { status: 'idle' } };
			return;
		}
		fork(
			Effect.gen(function* () {
				const load = integration_uis?.[def.name]?.setup;
				if (load !== undefined) {
					const own = yield* Effect.tryPromise({
						try: () => load(),
						catch: (cause) => ({
							message: `${t('This integration’s setup could not be loaded:')} ${cause instanceof Error ? cause.message : String(cause)}`
						})
					});
					if (own.create !== undefined) {
						createView = { kind: 'configure', definition: def.name, request: { status: 'idle' } };
						return;
					}
				}
				const outcome = yield* fuselage.native_act({
					'sys_integration.create': [{ integration: def.name, name: defTitle(def) }]
				});
				const createdId = yield* instanceMade(outcome, t('This connection could not be made.'));
				yield* reload();
				goInstance(createdId, 'account');
			}),
			(cause) => toast.error(cause.message)
		);
	};

	const deleteInstance = (i: Instance) => {
		fork(
			confirm_action({
				title: t('Delete {name}?').replace('{name}', i.name),
				body: t('Its credentials, sync progress, conversations and messages are deleted with it.'),
				confirm_label: t('Delete'),
				cancel_label: t('Cancel'),
				destructive: true
			}).pipe(
				Effect.flatMap((confirmed) =>
					confirmed
						? fuselage
								.native_act({
									'sys_integration.delete': [{ target: { id: i.id, revision: i.revision } }]
								})
								.pipe(
									Effect.flatMap((outcome) =>
										outcome.kind === 'committed'
											? Effect.sync(() => {
													if (openId === i.id) goInstance(null);
												}).pipe(Effect.andThen(reload()))
											: Effect.fail({ message: t('The request failed.') })
									)
								)
						: Effect.void
				)
			),
			(cause) => toast.error(cause.message)
		);
	};

	const disconnectInstance = (i: Instance, unpair: () => Effect.Effect<void>) => {
		fork(
			confirm_action({
				title: t('Disconnect {name}?').replace('{name}', i.name),
				body: t('This logs the account out and deletes its stored credentials.'),
				confirm_label: t('Disconnect'),
				cancel_label: t('Cancel'),
				destructive: true
			}).pipe(
				Effect.flatMap((confirmed) =>
					confirmed ? unpair().pipe(Effect.andThen(reload())) : Effect.void
				)
			)
		);
	};

	let configured = $state<string | null>(null);
	watch([() => configuration, () => settings], ([intent, currentSettings]) => {
		if (
			intent?.request.capability === 'integration.create' &&
			show !== 'envoys' &&
			configured !== intent.key
		) {
			configured = intent.key;
			const selected = intent.request.integration;
			const { name, configuration: given } = intent.request;
			filled = {
				...(name === undefined ? {} : { name }),
				...(given === undefined ? {} : { configuration: given })
			};
			pickedNewDef = workspaceDefinitions.find((d) => d.name === selected)?.name;
			createView =
				pickedNewDef === undefined
					? { kind: 'pick' }
					: { kind: 'configure', definition: pickedNewDef, request: { status: 'idle' } };
			return;
		}
		if (
			intent === null ||
			configured === intent.key ||
			intent.request.capability !== 'integration.manage'
		)
			return;
		const record = intent.request.record;
		if (
			currentSettings.instances.some(
				(instance) =>
					instance.id === record &&
					workspaceConnection(instance) &&
					connectionKind(definition(instance.integration)) === show
			)
		) {
			configured = intent.key;
			goInstance(record);
		}
	});

	const openedInstance = $derived(
		openId === null ? undefined : workspaceInstances.find((i) => i.id === openId)
	);
	const offers = observe_once(() => api.integration_offers());
	const offerOf = (integration: string) =>
		offers.current?.find((o) => o.integration === integration);
	const page = $derived(page_context(fuselage, ctx.ui));
	const activity = (def: Definition | undefined): ActivitySource => ({
		log: api.logs.list,
		sync:
			def?.syncs === true
				? {
						health: api.instance_sync_health,
						stopped: {
							list: api.instance_sync_dead_letters,
							retry: api.replay_instance_sync,
							retire: api.retire_instance_sync
						}
					}
				: undefined
	});
	const changed = (state: InstanceState | undefined, previous: InstanceState | undefined) => {
		if (
			previous !== undefined &&
			state !== previous &&
			(state === 'connected' || state === 'unpaired' || state === 'error')
		)
			fork(reload());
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

	const tableRows = $derived(
		workspaceInstances.map((inst) => {
			const def = definition(inst.integration);
			const drv = def?.driver ?? inst.integration;
			const envoys = boundEnvoysOf(inst.id).map((e) => e.name);
			return {
				id: inst.id,
				name: inst.name,
				provider: driverLabel(drv, t),
				state: inst.state,
				active: inst.active,
				account: inst.status?.state === 'connected' ? (inst.status.account ?? '—') : '—',
				address: addressOf(inst.configuration),
				envoys: envoys.join(', ') || '—',
				policies: policiesOf(inst.configuration).join(', ') || t('Admins only'),
				policy_list: policiesOf(inst.configuration),
				plugin: pluginOf(inst.configuration) || '—'
			};
		})
	);
	type ConnectionRow = (typeof tableRows)[number];
</script>

{#snippet statusCell({ row }: { row: ConnectionRow; value: unknown })}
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
{#snippet mcpPoliciesCell({ row }: { row: ConnectionRow; value: unknown })}
	{#if row.policy_list.length === 0}
		<span class="text-muted-foreground">{t('Admins only')}</span>
	{:else if on_inspect_policy !== undefined}
		<div class="flex flex-wrap gap-1">
			{#each row.policy_list as policy (policy)}
				<button
					type="button"
					data-policy-chip={policy}
					onclick={(event) => {
						event.stopPropagation();
						on_inspect_policy(policy);
					}}
					class="inline-flex items-center rounded-badge border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-micro text-foreground transition-colors hover:border-border-active hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
				>
					{policy}
				</button>
			{/each}
		</div>
	{:else}
		{row.policies}
	{/if}
{/snippet}

{#if tab !== null}
	<Stack gap="sm" size="fill" data-workspace-connections={show}>
		{#if offers.error !== undefined}
			<p role="alert" class="shrink-0 text-xs text-destructive">{t(offers.error.message)}</p>
		{/if}

		<Table
			{ctx}
			of={tableRows}
			key={`workspace-connections-${show}`}
			chrome="integrated"
			on_open={(row) => goInstance(row.id)}
			toolbar={{
				title: t(tab.title),
				description: t(tab.hint),
				...(workspaceDefinitions.length > 0 ? { new: add } : {})
			}}
			columns={show === 'mcp'
				? [
						{ field: 'name', label: t('Name') },
						{ field: 'address', label: t('Server address'), cell: monoCell },
						{ field: 'state', label: t('Status'), cell: statusCell },
						{ field: 'policies', label: t('Allowed policies'), cell: mcpPoliciesCell },
						{ field: 'plugin', label: t('Plugin') },
						{ field: 'active', label: t('Active') }
					]
				: show === 'channel'
					? [
							{ field: 'name', label: t('Name') },
							{ field: 'provider', label: t('Channel') },
							{ field: 'state', label: t('Status'), cell: statusCell },
							{ field: 'account', label: t('Account') },
							{ field: 'envoys', label: t('Envoys') },
							{ field: 'active', label: t('Active') }
						]
					: [
							{ field: 'name', label: t('Name') },
							{ field: 'provider', label: t('Integration') },
							{ field: 'state', label: t('Status'), cell: statusCell },
							{ field: 'account', label: t('Account') },
							{ field: 'active', label: t('Active') }
						]}
		>
			{#snippet empty()}
				{#if tableRows.length === 0 && unset.length > 0}
					<div class="flex h-full min-h-0 w-full flex-col overflow-y-auto px-4 py-6">
						<div class="m-auto flex w-full max-w-4xl flex-col gap-5">
							<EmptyState variant="inset" icon="link" title={t(tab.none)} hint={t(tab.none_hint)} />
							<div class="flex flex-col gap-2.5 border-t border-border/60 pt-4">
								<p class="text-overline">{t('Available to connect')}</p>
								<Grid minimum="card" gap="sm">
									{#each unset as def (def.name)}
										<div
											class="flex min-w-0 items-start justify-between gap-3 overflow-hidden rounded-control border border-border bg-background px-3 py-2.5"
											data-available-connection={def.name}
										>
											<div class="flex min-w-0 flex-1 items-start gap-2.5">
												<span
													class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-control border border-border bg-card"
												>
													<Icon
														name={offerOf(def.name)?.providers[0]?.icon ?? driverIcon(def.driver)}
														class="size-4"
													/>
												</span>
												<div class="min-w-0 flex-1">
													<p class="truncate text-xs font-medium text-foreground">
														{defTitle(def)}
													</p>
													{#if def.description !== ''}
														<p class="line-clamp-2 text-meta" title={t(def.description)}>
															{t(def.description)}
														</p>
													{/if}
												</div>
											</div>
											<Button
												variant="outline"
												class="h-7 shrink-0 self-center px-2.5 text-xs"
												onclick={() => installDefinition(def)}
											>
												{t('Set up')}
											</Button>
										</div>
									{/each}
								</Grid>
							</div>
						</div>
					</div>
				{:else}
					<EmptyState variant="inset" icon="link" title={t(tab.none)} hint={t(tab.none_hint)}>
						{#if workspaceDefinitions.length > 0}
							<Button variant="outline" onclick={add} data-connection-add>
								<Icon name="lucide:plus" class="size-4" />{t(tab.add)}
							</Button>
						{/if}
					</EmptyState>
				{/if}
			{/snippet}
		</Table>

		{#if tableRows.length > 0 && unset.length > 0}
			<Stack gap="xs" class="max-h-[40%] shrink-0 overflow-y-auto pr-0.5">
				<p class="text-overline">{t('Available to connect')}</p>
				<Grid minimum="card" gap="sm">
					{#each unset as def (def.name)}
						<div
							class="flex min-w-0 items-start justify-between gap-3 overflow-hidden rounded-control border border-border bg-card px-3 py-2.5"
							data-available-connection={def.name}
						>
							<div class="flex min-w-0 flex-1 items-start gap-2.5">
								<span
									class="mt-0.5 grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background"
								>
									<Icon
										name={offerOf(def.name)?.providers[0]?.icon ?? driverIcon(def.driver)}
										class="size-4"
									/>
								</span>
								<div class="min-w-0 flex-1">
									<p class="truncate text-xs font-medium text-foreground">{defTitle(def)}</p>
									{#if def.description !== ''}
										<p class="line-clamp-2 text-meta" title={t(def.description)}>
											{t(def.description)}
										</p>
									{/if}
								</div>
							</div>
							<Button
								variant="outline"
								class="h-7 shrink-0 self-center px-2.5 text-xs"
								onclick={() => installDefinition(def)}
							>
								{t('Set up')}
							</Button>
						</div>
					{/each}
				</Grid>
			</Stack>
		{/if}
	</Stack>

	<!-- Representation Sheet for the open connection -->
	<Sheet
		open={openedInstance !== undefined}
		on_open_change={(next) => {
			if (!next && openedInstance !== undefined) goInstance(null);
		}}
		title={openedInstance?.name ?? t('Connection')}
		memory={`connection-${show}`}
	>
		{#if openedInstance !== undefined}
			{@const inst = openedInstance}
			{@const def = definition(inst.integration)}
			{@const providers = offerOf(inst.integration)?.providers ?? []}
			{@const envoys = boundEnvoysOf(inst.id).map((e) => e.name)}
			<IntegrationSetup client={api.integration(inst.id)} on_state_change={changed} {t} {locale}>
				{#snippet children(source)}
					<ConnectionDetails
						{source}
						{...source.status?.state === 'connected'
							? { disconnect: () => disconnectInstance(inst, source.unpair) }
							: {}}
						uninstall={() => deleteInstance(inst)}
						{ctx}
						{page}
						connection={inst}
						driver={def?.driver ?? inst.integration}
						scope="workspace"
						configuration={def?.configuration}
						configuration_value={inst.configuration}
						revision={inst.revision}
						conversation={def?.conversation === true}
						{providers}
						client={api.integration(inst.id)}
						activity={activity(def)}
						ui={integration_uis?.[inst.integration]}
						can_edit
						shared_with={envoys}
						teams={settings.teams}
						members={memberChoices}
						policies={settings.policies}
						{on_inspect_policy}
						panel={openPanel}
						on_panel={(segment) => goInstance(inst.id, segment)}
						on_saved={() => fork(reload())}
						translate={(key) => fuselage.t(key)}
						{t}
						{locale}
					/>
				{/snippet}
			</IntegrationSetup>
		{/if}
	</Sheet>

	<!-- New Connection Sheet -->
	{#snippet newConnectionFooter()}
		{#if new_definition === undefined && workspaceDefinitions.length > 0}
			<div class="ml-auto flex items-center gap-2">
				<Button variant="ghost" onclick={() => (createView = null)}>{t('Cancel')}</Button>
				<Button
					disabled={chosenNewDef === undefined}
					onclick={() => {
						if (chosenNewDef !== undefined) {
							createView = {
								kind: 'configure',
								definition: chosenNewDef,
								request: { status: 'idle' }
							};
						}
					}}
				>
					{t('Continue')}
				</Button>
			</div>
		{/if}
	{/snippet}
	<Sheet
		open={createView !== null}
		on_open_change={(next) => {
			if (!next && createView !== null) {
				pickedNewDef = undefined;
				createView = null;
			}
		}}
		title={t(tab.add)}
		memory="settings-new-connection"
		class={new_definition && Object.keys(new_definition.configuration).length === 0
			? '[--sheet-h:auto]'
			: ''}
		footer={new_definition === undefined && workspaceDefinitions.length > 0
			? newConnectionFooter
			: undefined}
	>
		<div class="flex min-h-0 flex-1 flex-col gap-4" data-connection-create>
			{#if new_definition === undefined}
				<p class="text-meta">
					{t('Choose an integration, name the account, then pair its provider.')}
				</p>
				<Grid
					minimum="compact"
					gap="sm"
					{...newDefRadio.root_attrs()}
					aria-label={t('Choose integration')}
				>
					{#each workspaceDefinitions as defItem (defItem.name)}
						{@const active = newDefRadio.value === defItem.name}
						<button
							{...newDefRadio.item_attrs(defItem.name)}
							{@attach newDefRadio.item(defItem.name)}
							class="flex min-w-0 items-start gap-3 rounded-control border px-3 py-2.5 text-left transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {active
								? 'border-ring bg-surface-active ring-1 ring-inset ring-ring'
								: 'border-border-control bg-surface-subtle hover:bg-surface-hover'}"
							data-connection-choice={defItem.name}
						>
							<span
								class="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background"
							>
								<Icon name={driverIcon(defItem.driver)} class="size-4" />
							</span>
							<span class="min-w-0 flex-1">
								<span class="flex items-center justify-between gap-2">
									<span class="truncate text-sm font-medium text-foreground">
										{defTitle(defItem)}
									</span>
									{#if active}
										<Icon name="lucide:check" class="size-4 shrink-0 text-foreground" />
									{/if}
								</span>
								{#if defItem.description !== ''}
									<span class="line-clamp-2 text-meta">{t(defItem.description)}</span>
								{/if}
							</span>
						</button>
					{/each}
				</Grid>
			{:else}
				{@const creating_fields = new_definition.configuration}
				{#if workspaceDefinitions.length > 1}
					<Inline gap="sm" align="center" justify="between">
						<Inline gap="sm" align="center" class="min-w-0 flex-1">
							<span
								class="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background"
							>
								<Icon name={driverIcon(new_definition.driver)} class="size-4" />
							</span>
							<span class="truncate text-sm font-medium text-foreground">
								{defTitle(new_definition)}
							</span>
						</Inline>
						<Button variant="ghost" onclick={() => (createView = { kind: 'pick' })}>
							{t('Change')}
						</Button>
					</Inline>
					{#if new_definition.description}
						<p class="text-sm text-muted-foreground [overflow-wrap:anywhere]">
							{t(new_definition.description)}
						</p>
					{/if}
				{/if}
				{#key new_definition.name}
					{#await integration_uis?.[new_definition.name]?.setup?.()}
						<div
							role="status"
							aria-busy="true"
							class="flex items-center gap-2 text-sm text-muted-foreground"
						>
							<Spinner class="size-4" /><span>{t('Loading…')}</span>
						</div>
					{:then companion}
						{#if companion?.create !== undefined}
							<companion.create
								integration={new_definition.name}
								create={create_connection(new_definition.name)}
								busy={create_busy}
								error={create_error}
								{t}
								{locale}
							/>
						{:else}
							<Form
								{ctx}
								of="sys_integration"
								mode="create"
								values={{
									integration: new_definition.name,
									...(filled.name !== undefined
										? { name: filled.name }
										: show === 'mcp'
											? {}
											: { name: defTitle(new_definition) }),
									...(filled.configuration === undefined
										? {}
										: { configuration: filled.configuration })
								}}
								submit={t(tab.add)}
								on_outcome={(outcome) => {
									if (outcome.kind !== 'committed') return;
									const record = outcome.records.find((row) => row.model === 'sys_integration');
									if (record === undefined) return;
									createView = null;
									fork(reload());
									goInstance(record.id, 'account');
								}}
							>
								<Field {ctx} name="name" label={t('Name')} />
								{#if Object.keys(creating_fields).length > 0}
									<Field {ctx} name="configuration" label="">
										{#snippet editor(field)}
											{#if new_definition.driver === 'mcp'}
												<McpSettings
													client={null}
													scope="workspace"
													show_tools={false}
													policies={settings.policies}
													{on_inspect_policy}
													{field}
													{t}
												/>
											{:else}
												<ConfigurationFields
													{ctx}
													{page}
													connection={null}
													integration={new_definition.name}
													settings={integration_uis?.[new_definition.name]?.settings}
													fields={creating_fields}
													{field}
													{t}
													translate={(key) => fuselage.t(key)}
												/>
											{/if}
										{/snippet}
									</Field>
								{/if}
							</Form>
						{/if}
					{:catch cause}
						<p role="alert" class="text-sm text-destructive">
							{t('This integration’s setup could not be loaded:')}
							{cause instanceof Error ? cause.message : String(cause)}
						</p>
					{/await}
				{/key}
			{/if}
		</div>
	</Sheet>
{:else}
	{@const envoyPanel = toEnvoyPanel(item?.panel)}
	<Envoys
		{ctx}
		{api}
		{fuselage}
		{settings}
		{t}
		{locale}
		item={item !== undefined
			? { id: item.id, ...(envoyPanel === undefined ? {} : { panel: envoyPanel }) }
			: undefined}
		{on_navigate}
		{on_inspect_policy}
		{configuration}
		{reload}
	/>
{/if}
