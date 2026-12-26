<!-- One tab of Settings → Connections: the workspace's connections of one kind (channels, integrations or MCP servers;
a member's own accounts are theirs, at `/connections`), each a row that opens in place (`ConnectionDetails`), or the
envoys and their channels. -->
<script lang="ts">
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { Effect, Predicate } from 'effect';
	import type { Value } from '@norbital-ai/store/kind';
	import type { InstanceState } from '@norbital-ai/host-api';
	import { create_radio_group, watch } from '@norbital-ai/ui/behaviors';
	import {
		Button,
		EmptyState,
		Field,
		Form,
		Icon,
		Sheet,
		Spinner,
		type UiContext
	} from '@norbital-ai/ui';
	import { Grid, Inline, Stack } from '@norbital-ai/ui/layout';
	import IntegrationCard from '../../page/IntegrationCard.svelte';
	import type { ActivitySource } from './ConnectionActivity.svelte';
	import ConfigurationFields from './ConfigurationFields.svelte';
	import ConnectionDetails from './ConnectionDetails.svelte';
	import McpSettings from './McpSettings.svelte';
	import {
		connectionKind,
		connectionLabel,
		driverIcon,
		instanceMade,
		workspaceChoice,
		workspaceConnection,
		type ConnectionDetailsProps,
		type ConnectionKind,
		type IntegrationUi
	} from './setup.ts';
	import type { Json } from '../../decl/values.ts';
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
		configuration?: SystemUiIntent | null;
	} = $props();

	type Instance = Settings['instances'][number];
	type Definition = Settings['integrations'][number];
	const definition = (name: Value | undefined): Definition | undefined =>
		settings.integrations.find((d) => d.name === name);
	const declaredIntegrations = $derived(
		new Set(settings.integrations.filter((d) => d.declared).map((d) => d.name))
	);
	const boundEnvoysOf = (instanceId: string) =>
		settings.envoy_channels
			.filter((ec) => ec.integration === instanceId)
			.map((ec) => settings.envoys.find((e) => e.id === ec.envoy))
			.filter((e): e is NonNullable<typeof e> => e !== undefined);
	/** This tab's workspace connections (`owner === null`, excluding envoy-only channels). */
	const workspaceInstances = $derived(
		settings.instances.filter(
			(i) =>
				workspaceConnection(i, settings.envoy_channels, declaredIntegrations) &&
				connectionKind(definition(i.integration)) === show
		)
	);
	/** What this tab can add, the workspace's own definitions first. */
	const workspaceDefinitions = $derived(
		settings.integrations
			.filter((d) => workspaceChoice(d) && connectionKind(d) === show)
			.toSorted((a, b) => Number(b.custom === true) - Number(a.custom === true) || a.name.localeCompare(b.name))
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
	/** Each tab in the person's words: what it holds, and what adding to it is called. */
	const TABS = {
		channel: {
			title: 'Channels',
			hint: 'Where messages come in and go out. Envoys answer on them, and automations send through them.',
			add: 'Add channel',
			none: 'No channels yet',
			none_hint: 'A channel is an account messages arrive on: a chat number or a mailbox.'
		},
		integration: {
			title: 'Integrations',
			hint: 'The other systems this workspace’s own source declares. It reads from them and writes to them.',
			add: 'Add account',
			none: 'No integrations yet',
			none_hint: 'An integration is declared in this workspace’s source, then connected here.'
		},
		mcp: {
			title: 'MCP servers',
			hint: 'Tool servers Norbius can use, added by their address.',
			add: 'Add MCP server',
			none: 'No MCP servers yet',
			none_hint: 'Add a server by its address. Norbius is offered its tools once you have looked at them.'
		}
	} as const;
	const tab = $derived(show === 'envoys' ? null : TABS[show]);
	/**
	 * A declared channel or integration that has no account yet stands in the list, to be set up. MCP servers are added
	 * by address alone, so theirs is the one Add button.
	 */
	const unset = $derived(
		show === 'mcp' ? [] : workspaceDefinitions.filter((d) => !installedDefinitions.has(d.name))
	);
	/** Adding opens the one definition there is, or the choice between several. */
	const add = () => {
		const [only, ...more] = workspaceDefinitions;
		pickedNewDef = undefined;
		filled = {};
		view =
			only !== undefined && more.length === 0
				? { kind: 'create_configure', definition: only.name, request: { status: 'idle' } }
				: { kind: 'create_pick' };
	};
	/** An MCP server is told from the next by where it is: its address, in place of the same sentence under each. */
	const addressOf = (configuration: Json): string => {
		const url = Predicate.isObject(configuration) ? configuration['url'] : undefined;
		return typeof url === 'string' ? url : '';
	};
	const defTitle = (def: Definition) => (def.title ? t(def.title) : connectionLabel(def.name, def, t));
	const hasRequiredConfig = (def: Definition) =>
		Object.values(def.configuration).some((field) => field.optional !== true && field.default === undefined);

	// ── the list with at most one connection open in it, or the new-connection sheet's steps ──
	type CreateStatus =
		| { readonly status: 'idle' }
		| { readonly status: 'submitting' }
		| { readonly status: 'failed'; readonly message: string };
	type IntegrationView =
		| { readonly kind: 'list' }
		| { readonly kind: 'create_pick' }
		| { readonly kind: 'create_configure'; readonly definition: string; readonly request: CreateStatus }
		| { readonly kind: 'open'; readonly instanceId: string };
	let view = $state<IntegrationView>({ kind: 'list' });
	const open = $derived(view.kind === 'open' ? view.instanceId : null);
	const creating = $derived(view.kind === 'create_pick' || view.kind === 'create_configure');
	let pickedNewDef = $state<string | undefined>(undefined);
	/** What Norbius's request already holds of the connection being added: its form opens on it. */
	type Filled = { readonly name?: string; readonly configuration?: { readonly [key: string]: Json } };
	let filled = $state.raw<Filled>({});
	const chosenNewDef = $derived(pickedNewDef ?? workspaceDefinitions[0]?.name);
	const newDefRadio = create_radio_group({
		items: () => workspaceDefinitions.map((item) => item.name),
		value: () => chosenNewDef,
		orientation: 'both',
		on_change: (next) => {
			pickedNewDef = next;
		}
	});
	const new_definition = $derived.by(() => {
		if (view.kind !== 'create_configure') return undefined;
		const definition = view.definition;
		return workspaceDefinitions.find((item) => item.name === definition);
	});
	const create_busy = $derived(
		view.kind === 'create_configure' && view.request.status === 'submitting'
	);
	const create_error = $derived(
		view.kind === 'create_configure' && view.request.status === 'failed'
			? view.request.message
			: null
	);

	/** A definition's own create step makes the row as the generic form does, then opens its management view. */
	const create_connection = (integration: string) => (input: { name: string; configuration?: Json }) =>
		Effect.suspend(() => {
			view = {
				kind: 'create_configure',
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
					Effect.flatMap((outcome) => instanceMade(outcome, t('This connection could not be made.'))),
					Effect.tap((id) =>
						Effect.sync(() => {
							view = { kind: 'open', instanceId: id };
						})
					),
					Effect.andThen(reload()),
					Effect.catch((cause) =>
						Effect.sync(() => {
							view = {
								kind: 'create_configure',
								definition: integration,
								request: { status: 'failed', message: cause.message }
							};
						})
					),
					Effect.ensuring(
						Effect.sync(() => {
							if (view.kind === 'create_configure' && view.request.status === 'submitting') {
								view = { ...view, request: { status: 'idle' } };
							}
						})
					)
				);
		});

	/** One-click install when no required config or custom create step exists; otherwise opens the create sheet preselected. */
	const installDefinition = (def: Definition) =>
		Effect.gen(function* () {
			if (hasRequiredConfig(def)) {
				view = { kind: 'create_configure', definition: def.name, request: { status: 'idle' } };
				return null;
			}
			const load = integration_uis?.[def.name]?.setup;
			if (load !== undefined) {
				const own = yield* Effect.tryPromise({
					try: () => load(),
					catch: (cause) => ({
						message: `${t('This integration’s setup could not be loaded:')} ${cause instanceof Error ? cause.message : String(cause)}`
					})
				});
				if (own.create !== undefined) {
					view = { kind: 'create_configure', definition: def.name, request: { status: 'idle' } };
					return null;
				}
			}
			const outcome = yield* fuselage.native_act({
				'sys_integration.create': [
					{
						integration: def.name,
						name: defTitle(def)
					}
				]
			});
			const createdId = yield* instanceMade(outcome, t('This connection could not be made.'));
			yield* reload();
			return createdId;
		});

	const resumeInstance = (i: Instance) =>
		fuselage
			.native_act({
				'sys_integration.update': [{ target: { id: i.id, revision: i.revision }, set: { active: true } }]
			})
			.pipe(
				Effect.flatMap((outcome) =>
					outcome.kind === 'committed'
						? reload()
						: Effect.fail({ message: t('This connection could not be made.') })
				)
			);

	const deleteInstanceDirect = (i: Instance) =>
		fuselage.native_act({ 'sys_integration.delete': [{ target: { id: i.id, revision: i.revision } }] }).pipe(
			Effect.flatMap((outcome) =>
				outcome.kind === 'committed'
					? Effect.sync(() => {
							if (open === i.id) view = { kind: 'list' };
						}).pipe(Effect.andThen(reload()))
					: Effect.fail({ message: t('The request failed.') })
			)
		);

	let configured = $state<string | null>(null);
	watch([() => configuration, () => settings], ([intent, current]) => {
		if (intent?.request.capability === 'integration.create' && show !== 'envoys' && configured !== intent.key) {
			configured = intent.key;
			const selected = intent.request.integration;
			const { name, configuration: given } = intent.request;
			filled = { ...(name === undefined ? {} : { name }), ...(given === undefined ? {} : { configuration: given }) };
			pickedNewDef = workspaceDefinitions.find((item) => item.name === selected)?.name;
			view = pickedNewDef === undefined
				? { kind: 'create_pick' }
				: { kind: 'create_configure', definition: pickedNewDef, request: { status: 'idle' } };
			return;
		}
		if (
			intent === null ||
			configured === intent.key ||
			intent.request.capability !== 'integration.manage'
		)
			return;
		const record = intent.request.record;
		const declared = new Set(current.integrations.filter((d) => d.declared).map((d) => d.name));
		if (
			current.instances.some(
				(instance) =>
					instance.id === record &&
					workspaceConnection(instance, current.envoy_channels, declared) === (show !== 'envoys')
			)
		) {
			configured = intent.key;
			view = { kind: 'open', instanceId: record };
		}
	});
	const current = $derived(settings.instances.find((i) => i.id === open));
	const offers = observe_once(() => api.integration_offers());
	const offerOf = (integration: string) =>
		offers.current?.find((item) => item.integration === integration);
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
		if (previous !== undefined && state !== previous && (state === 'connected' || state === 'unpaired' || state === 'error'))
			fork(reload());
	};
</script>

{#snippet connection(instance: Instance)}
	{@const def = definition(instance.integration)}
	{@const providers = offerOf(instance.integration)?.providers ?? []}
	{@const envoys = boundEnvoysOf(instance.id).map(({ name }) => name)}
	{#snippet shared()}
		<p class="truncate text-meta">{t('Shared with {names}').replace('{names}', envoys.join(', '))}</p>
	{/snippet}
	{#snippet details(given: ConnectionDetailsProps)}
		<ConnectionDetails
			{...given}
			{ctx}
			{page}
			connection={instance}
			driver={def?.driver ?? instance.integration}
			configuration={def?.configuration}
			conversation={def?.conversation === true}
			{providers}
			client={api.integration(instance.id)}
			activity={activity(def)}
			ui={integration_uis?.[instance.integration]}
			can_edit
			shared_with={envoys}
			teams={settings.teams}
			members={memberChoices}
			policies={settings.policies}
			on_saved={() => fork(reload())}
			translate={(key) => fuselage.t(key)}
			{t}
			{locale}
		/>
	{/snippet}
	<IntegrationCard
		driver={def?.driver ?? instance.integration}
		name={instance.name}
		description={show === 'mcp'
			? addressOf(instance.configuration)
			: def?.description
				? t(def.description)
				: ''}
		{providers}
		providers_ready={!offers.loading}
		instance={{ id: instance.id, status: instance.status, active: instance.active }}
		client={(id) => api.integration(id)}
		ui={integration_uis?.[instance.integration]}
		meta={envoys.length > 0 ? shared : undefined}
		delivery={def?.conversation === true ? instance.delivery : undefined}
		sync_health={def?.syncs === true ? () => api.instance_sync_health(instance.id) : undefined}
		on_resume={() => resumeInstance(instance)}
		on_delete={() => deleteInstanceDirect(instance)}
		on_state_change={changed}
		{details}
		bind:open={
			() => open === instance.id,
			(next) => (view = next ? { kind: 'open', instanceId: instance.id } : { kind: 'list' })
		}
		{t}
		{locale}
	/>
{/snippet}

{#if tab !== null}
	<Stack gap="md" data-workspace-connections={show}>
		<Stack gap="xs">
			<div class="flex min-h-8 min-w-0 items-center justify-between gap-3">
				<h3 class="min-w-0 truncate text-sm font-medium text-foreground">{t(tab.title)}</h3>
				{#if workspaceDefinitions.length > 0 && unset.length < workspaceDefinitions.length}
					<Button variant="outline" class="shrink-0" onclick={add} data-connection-add>
						<Icon name="lucide:plus" class="size-4" />{t(tab.add)}
					</Button>
				{/if}
			</div>
			<p class="text-meta">{t(tab.hint)}</p>
		</Stack>

		{#if offers.error !== undefined}
			<p role="alert" class="text-sm text-destructive">{t(offers.error.message)}</p>
		{/if}

		{#each workspaceInstances as instance (instance.id)}
			{@render connection(instance)}
		{/each}
		{#each unset as def (def.name)}
			<IntegrationCard
				driver={def.driver}
				name={defTitle(def)}
				description={def.description ? t(def.description) : ''}
				providers={offerOf(def.name)?.providers ?? []}
				providers_ready={!offers.loading}
				instance={null}
				client={(id) => api.integration(id)}
				create={() => installDefinition(def)}
				ui={integration_uis?.[def.name]}
				{t}
				{locale}
			/>
		{/each}
		{#if workspaceInstances.length === 0 && unset.length === 0}
			<EmptyState variant="inset" icon="link" title={t(tab.none)} hint={t(tab.none_hint)} />
		{/if}
	</Stack>

	{#snippet newConnectionFooter()}
		{#if new_definition === undefined && workspaceDefinitions.length > 0}
			<div class="ml-auto flex items-center gap-2">
				<Button variant="ghost" onclick={() => (view = { kind: 'list' })}>{t('Cancel')}</Button>
				<Button
					disabled={chosenNewDef === undefined}
					onclick={() => {
						if (chosenNewDef !== undefined) {
							view = {
								kind: 'create_configure',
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
		open={creating}
		on_open_change={(next) => {
			if (!next && creating) {
				pickedNewDef = undefined;
				view = { kind: 'list' };
			}
		}}
		title={t(tab.add)}
		memory="settings-new-connection"
		class={new_definition && Object.keys(new_definition.configuration).length === 0 ? '[--sheet-h:auto]' : ''}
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
						{#each workspaceDefinitions as item (item.name)}
							{@const active = newDefRadio.value === item.name}
							<button
								{...newDefRadio.item_attrs(item.name)}
								{@attach newDefRadio.item(item.name)}
								class="flex min-w-0 items-start gap-3 rounded-control border px-3 py-2.5 text-left transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {active
									? 'border-ring bg-surface-active ring-1 ring-inset ring-ring'
									: 'border-border-control bg-surface-subtle hover:bg-surface-hover'}"
								data-connection-choice={item.name}
							>
								<span class="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background">
									<Icon name={driverIcon(item.driver)} class="size-4" />
								</span>
								<span class="min-w-0 flex-1">
									<span class="flex items-center justify-between gap-2">
										<span class="truncate text-sm font-medium text-foreground">
											{defTitle(item)}
										</span>
										{#if active}
											<Icon name="lucide:check" class="size-4 shrink-0 text-foreground" />
										{/if}
									</span>
									{#if item.description !== ''}
										<span class="line-clamp-2 text-meta">{t(item.description)}</span>
									{/if}
								</span>
							</button>
						{/each}
					</Grid>
				{:else}
					{@const creating_fields = new_definition.configuration}
					{#if workspaceDefinitions.length > 1}
						<Inline gap="sm" align="center" justify="between">
							<Inline gap="sm" align="center" class="min-w-0">
								<span class="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background">
									<Icon name={driverIcon(new_definition.driver)} class="size-4" />
								</span>
								<span class="truncate text-sm font-medium text-foreground">
									{defTitle(new_definition)}
								</span>
							</Inline>
							<Button
								variant="ghost"
								onclick={() => {
									view = { kind: 'create_pick' };
								}}>{t('Change')}</Button
							>
						</Inline>
						{#if new_definition.description}
							<p class="text-sm text-muted-foreground [overflow-wrap:anywhere]">{t(new_definition.description)}</p>
						{/if}
					{/if}
					{#key new_definition.name}
						{#await integration_uis?.[new_definition.name]?.setup?.()}
							<div role="status" aria-busy="true" class="flex items-center gap-2 text-sm text-muted-foreground">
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
										// a server is named for what it is; any other account takes its definition's name
										...(filled.name !== undefined
											? { name: filled.name }
											: show === 'mcp'
												? {}
												: { name: defTitle(new_definition) }),
										...(filled.configuration === undefined ? {} : { configuration: filled.configuration })
									}}
									submit={t(tab.add)}
									on_outcome={(outcome) => {
										if (outcome.kind !== 'committed') return;
										const record = outcome.records.find((row) => row.model === 'sys_integration');
										if (record === undefined) return;
										view = { kind: 'open', instanceId: record.id };
										fork(reload());
									}}
								>
									<Field {ctx} name="name" label={t('Name')} />
									{#if Object.keys(creating_fields).length > 0}
										<Field {ctx} name="configuration" label="">
											{#snippet editor(field)}
												{#if new_definition.driver === 'mcp'}
													<McpSettings client={null} policies={settings.policies} {field} {t} />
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
	<Envoys
		{ctx}
		{api}
		{fuselage}
		{settings}
		{t}
		{locale}
		{configuration}
		on_manage={(instance) => (view = { kind: 'open', instanceId: instance })}
		{reload}
	/>
	<!-- an envoy's channel is managed over the envoys, as the connection it is -->
	<Sheet
		open={current !== undefined}
		on_open_change={(next) => {
			if (!next) view = { kind: 'list' };
		}}
		title={current?.name ?? t('Connection')}
		memory="settings-envoy-channel"
	>
		{#if current !== undefined}{@render connection(current)}{/if}
	</Sheet>
{/if}
