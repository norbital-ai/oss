<!--
	@component Reusable plugin-style connection grid driven by Fuselage's shared connection FSM.
	Lists one kind of integration, never both: `scope="personal"` the member's own accounts (personal integrations,
	defaulting to `ctx.personal_connections`) or `scope="workspace"` the workspace's shared accounts (`owner = null`, the
	declared workspace integrations). Each connected card shows its health.
	Handles querying `sys_integration`, `integration_offers()`, install/uninstall/resume, and full-height
	Connection / Settings (Import start, Configuration, Listening scope, Classifier) / History tabs inside each card's Sheet.
-->
<script lang="ts">
	import { Effect, Option, Schema } from 'effect';
	import type { Snippet } from 'svelte';
	import { observe_once } from '@norbital-ai/ui/effect';
	import {
		Alert,
		Button,
		EmptyState,
		Field,
		Form,
		Spinner,
		type UiContext
	} from '@norbital-ai/ui';
	import { Grid, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import { ImportStart as ImportStartSchema, type ImportStartInput } from '@norbital-ai/host-api';
	import type { PersonalIntegrationName, WorkspaceIntegrationName } from '../decl/names.ts';
	import { classifierConfigOf, listeningScopeOf } from '../engine/integrations/scope.ts';
	import type { ShellFuselage } from '../shell/runtime.ts';
	import IntegrationCard from './IntegrationCard.svelte';
	import { listedConnections } from './connection-fsm.ts';
	import ClassifierEditor from '../shell/integration/ClassifierEditor.svelte';
	import ConfigurationFields from '../shell/integration/ConfigurationFields.svelte';
	import ConnectionHistory from '../shell/integration/ConnectionHistory.svelte';
	import ImportStart from '../shell/integration/ImportStart.svelte';
	import ListeningScopeEditor from '../shell/integration/ListeningScopeEditor.svelte';
	import { importStartDraft, toImportStart } from '../shell/integration/import-start.ts';
	import { humanise_word, shell_zh } from '../shell/i18n.ts';
	import { driverIcon, driverLabel, type IntegrationSetupProps } from '../shell/integration/setup.ts';

	type ConnectionsContext = UiContext &
		Pick<
			ShellFuselage,
			| 'actor'
			| 'locale'
			| 'catalog'
			| 'integration'
			| 'integration_offers'
			| 'integration_setup'
			| 'integration_sync_health'
			| 'personal_connections'
		>;

	type BaseProps = {
		/** The page's Fuselage context: the viewer, their locale and the workspace's integrations. */
		ctx: ConnectionsContext;
		/** Optional display overrides (name, description, icon) keyed by integration definition name. */
		labels?:
			| Readonly<
					Record<
						string,
						{ readonly name?: string; readonly description?: string; readonly icon?: string }
					>
			  >
			| undefined;
		/** Optional extra settings rendered inside a connection's Settings tab (`close` closes the card Sheet before opening another). */
		manage?:
			| Snippet<[{ integration: string; instance: string; close: () => void }]>
			| undefined;
		/** Optional translator for framework/configuration strings; defaults to Fuselage's built-in locale strings. */
		translate?: ((key: string) => string) | undefined;
		/** The title shown when there is no connection to offer. */
		empty_title?: string | undefined;
		/** The line under that title. */
		empty_hint?: string | undefined;
	};
	type Props =
		| (BaseProps & {
				/** `'personal'` (default): the viewer's own accounts. */
				scope?: 'personal' | undefined;
				/** Explicit personal definitions to offer; defaults to `ctx.personal_connections`. */
				integrations?: readonly PersonalIntegrationName[] | undefined;
		  })
		| (BaseProps & {
				/** `'workspace'`: shared workspace accounts (`owner = null`). */
				scope: 'workspace';
				/** Explicit workspace definitions to offer; defaults to declared workspace definitions and installed rows. */
				integrations?: readonly WorkspaceIntegrationName[] | undefined;
		  });

	let {
		ctx,
		scope = 'personal',
		integrations,
		labels,
		manage,
		translate,
		empty_title,
		empty_hint
	}: Props = $props();

	const t = $derived(
		(key: string) =>
			ctx.locale.toLowerCase().startsWith('zh') ? (shell_zh()[key] ?? key) : key
	);

	const me = $derived(ctx.actor?.kind === 'member' ? ctx.actor.id : null);
	const admin = $derived(ctx.actor?.kind === 'member' && ctx.actor.admin);
	const canRead = $derived(ctx.catalog?.['sys_integration'] !== undefined);
	const canCreate = $derived(ctx.catalog?.['sys_integration']?.create !== undefined);
	const canUpdate = $derived(ctx.catalog?.['sys_integration']?.update !== undefined);
	const canDelete = $derived(ctx.catalog?.['sys_integration']?.delete !== undefined);
	const canReadTeams = $derived(ctx.catalog?.['sys_team'] !== undefined);
	const canReadMembers = $derived(ctx.catalog?.['sys_user'] !== undefined);

	const offers = observe_once(() => ctx.integration_offers());
	const offerOf = (integration: string) =>
		offers.current?.find((item) => item.integration === integration);

	const accounts = $derived(
		!canRead || ctx.ui.fuselage === undefined || (scope === 'personal' && me === null)
			? null
			: ctx.ui.fuselage.query({
					sys_integration: {
						where:
							scope === 'personal' && me !== null
								? { owner: { eq: me } }
								: { owner: { is_null: true } },
						fields: [
							'name',
							'integration',
							'owner',
							'active',
							'status',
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

	const directoryQuery = $derived(
		ctx.ui.fuselage === undefined || (!canReadTeams && !canReadMembers)
			? null
			: ctx.ui.fuselage.query({
					...(canReadTeams
						? { sys_team: { fields: ['name'], order_by: 'name', limit: 200 } }
						: {}),
					...(canReadMembers
						? {
								sys_user: {
									where: { active: { eq: true } },
									fields: ['name', 'email', 'phone'],
									order_by: 'name',
									limit: 500
								}
							}
						: {})
				})
	);

	const TeamRowSchema = Schema.Struct({ id: Schema.String, name: Schema.String });
	const MemberRowSchema = Schema.Struct({
		id: Schema.String,
		name: Schema.NullOr(Schema.String),
		email: Schema.NullOr(Schema.String),
		phone: Schema.NullOr(Schema.String)
	});
	const isTeamRow = Schema.is(TeamRowSchema);
	const isMemberRow = Schema.is(MemberRowSchema);

	const teamOptions = $derived(
		(directoryQuery?.current?.['sys_team']?.rows ?? []).filter(isTeamRow)
	);
	const memberOptions = $derived(
		(directoryQuery?.current?.['sys_user']?.rows ?? []).filter(isMemberRow)
	);

	const AccountRowSchema = Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		integration: Schema.String,
		owner: Schema.NullOr(Schema.String),
		active: Schema.Boolean,
		status: Schema.NullOr(Schema.Json),
		import_start: Schema.NullOr(Schema.Json),
		listen: Schema.NullOr(Schema.Json),
		classifier: Schema.NullOr(Schema.Json),
		revision: Schema.Number
	});
	type AccountRow = typeof AccountRowSchema.Type;
	type AccountTarget = { readonly id: string; readonly revision: number };
	const isAccountRow = Schema.is(AccountRowSchema);

	const rows = $derived<readonly AccountRow[]>(
		(accounts?.current?.['sys_integration']?.rows ?? []).filter(isAccountRow)
	);

	const listed = $derived(
		listedConnections(
			scope,
			offers.current ?? [],
			rows,
			integrations ??
				(scope === 'personal' && ctx.personal_connections.length > 0
					? ctx.personal_connections
					: undefined)
		)
	);

	const displayNameOf = (integration: string, fallback?: string): string => {
		const override = labels?.[integration]?.name;
		if (override !== undefined && override !== '') return override;
		if (fallback !== undefined && fallback !== '') return fallback;
		const offer = offerOf(integration);
		if (offer?.title !== undefined && offer.title !== '') return t(offer.title);
		if (offer !== undefined && offer.custom !== true) return driverLabel(offer.driver);
		return humanise_word(integration);
	};

	const displayIconOf = (integration: string): string => {
		const override = labels?.[integration]?.icon;
		if (override !== undefined && override !== '') return override;
		const offer = offerOf(integration);
		return offer?.providers[0]?.icon ?? driverIcon(offer?.driver ?? integration);
	};

	const displayDescOf = (integration: string): string => {
		const override = labels?.[integration]?.description;
		if (override !== undefined && override !== '') return override;
		const desc = offerOf(integration)?.description ?? '';
		return desc === '' ? '' : t(desc);
	};

	const setupEntryOf = (integration: string) => {
		const load = ctx.integration_setup(integration);
		return load === undefined ? undefined : { load };
	};

	const install = (integration: string, owner: string | null) => {
		const fuselage = ctx.ui.fuselage;
		if (fuselage === undefined)
			return Effect.fail({ message: t('This connection could not be made.') });
		return fuselage
			.act({
				'sys_integration.create': [
					{
						integration,
						name: displayNameOf(integration),
						owner
					}
				]
			})
			.pipe(
				Effect.flatMap((outcome) => {
					const created =
						'records' in outcome
							? outcome.records.find((row) => row.model === 'sys_integration')
							: undefined;
					return created === undefined
						? Effect.fail({ message: t('This connection could not be made.') })
						: Effect.succeed(created.id);
				}),
				Effect.mapError((cause) => ({ message: cause.message }))
			);
	};

	const uninstall = (row: AccountTarget) => {
		const fuselage = ctx.ui.fuselage;
		if (fuselage === undefined) return Effect.fail({ message: t('The request failed.') });
		return fuselage
			.act({
				'sys_integration.delete': [{ target: { id: row.id, revision: row.revision } }]
			})
			.pipe(
				Effect.asVoid,
				Effect.mapError((cause) => ({ message: cause.message }))
			);
	};

	const resume = (row: AccountTarget) => {
		const fuselage = ctx.ui.fuselage;
		if (fuselage === undefined)
			return Effect.fail({ message: t('This connection could not be made.') });
		return fuselage
			.act({
				'sys_integration.update': [
					{ target: { id: row.id, revision: row.revision }, set: { active: true } }
				]
			})
			.pipe(
				Effect.asVoid,
				Effect.mapError((cause) => ({ message: cause.message }))
			);
	};

	/** Keeps in-progress Import start edits (e.g. partial date/timezone) without snapping back before valid. */
	let importDrafts = $state<Record<string, ImportStartInput>>({});
	const clearImportDraft = (id: string) => {
		if (importDrafts[id] === undefined) return;
		const next = { ...importDrafts };
		delete next[id];
		importDrafts = next;
	};
	const decodeStoredImportStart = (raw: unknown) =>
		Option.getOrNull(Schema.decodeUnknownOption(ImportStartSchema)(raw));
</script>

{#snippet settingsTab(
	account: AccountRow,
	source: IntegrationSetupProps,
	close: () => void,
	onUninstall?: () => void
)}
	{@const offer = offerOf(account.integration)}
	{@const configFields = offer?.configuration ?? {}}
	{@const canEdit = canUpdate && (scope === 'personal' || admin)}
	{@const hasConfig = Object.keys(configFields).length > 0 && canEdit}
	{@const isConversation = offer?.conversation === true}
	{@const hasListen = isConversation && canEdit}
	{@const pool =
		source.status?.providers && source.status.providers.length > 0
			? source.status.providers
			: (offer?.providers ?? [])}
	{@const importProvider =
		pool.find((p) => p.id === source.status?.provider && p.import_start !== undefined) ??
		pool.find((p) => p.import_start !== undefined)}
	{@const hasImportStart = importProvider !== undefined && canEdit}
	{#if hasImportStart || hasConfig || hasListen}
		<Form
			{ctx}
			of="sys_integration"
			mode="update"
			id={account.id}
			size="fill"
			submit={t('Save')}
			on_outcome={(outcome) => {
				if (outcome.kind === 'committed') clearImportDraft(account.id);
			}}
			on_reset={() => clearImportDraft(account.id)}
		>
			{#snippet children()}
				<Stack gap="lg">
					{#if hasImportStart && importProvider !== undefined}
						<Field {ctx} name="import_start" label={t('Import start')}>
							{#snippet editor(field)}
								{@const stored = decodeStoredImportStart(field.value)}
								<ImportStart
									provider={importProvider}
									heading={false}
									value={importDrafts[account.id] ?? importStartDraft(stored, importProvider)}
									on_change={(next) => {
										importDrafts = { ...importDrafts, [account.id]: next };
										const resolved = toImportStart(next, importProvider);
										if (resolved !== null)
											field.on_change(resolved.kind === 'all' ? null : resolved);
									}}
									busy={field.disabled}
									{t}
									locale={ctx.locale}
								/>
							{/snippet}
						</Field>
					{/if}
					{#if hasConfig}
						<Field {ctx} name="configuration" label={t('Configuration')}>
							{#snippet editor(field)}
								<ConfigurationFields
									{ctx}
									integration={account.integration}
									fields={configFields}
									{field}
									{t}
									translate={translate ?? t}
								/>
							{/snippet}
						</Field>
					{/if}
					{#if hasListen}
						<Field {ctx} name="listen" label={t('Listening scope')}>
							{#snippet editor(field)}
								<ListeningScopeEditor
									driver={offer?.driver ?? account.integration}
									instance={account.id}
									client={ctx.integration(account.id)}
									value={listeningScopeOf(field.value)}
									on_change={(next) => field.on_change(next)}
									teams={teamOptions}
									members={memberOptions}
									disabled={field.disabled}
									{t}
								/>
							{/snippet}
						</Field>
						<Field {ctx} name="classifier" label={t('Auto-processing')}>
							{#snippet editor(field)}
								<ClassifierEditor
									value={classifierConfigOf(field.value)}
									on_change={(next) => field.on_change(next)}
									disabled={field.disabled}
									{t}
								/>
							{/snippet}
						</Field>
					{/if}
					{#if manage !== undefined}
						<div class="border-t border-border pt-4">
							{@render manage({ integration: account.integration, instance: account.id, close })}
						</div>
					{/if}
				</Stack>
			{/snippet}
			{#snippet actions()}
				{#if onUninstall !== undefined}
					<Button
						type="button"
						variant="ghost"
						class="mr-auto text-destructive"
						data-uninstall
						onclick={onUninstall}
					>
						{t('Uninstall')}
					</Button>
				{/if}
			{/snippet}
		</Form>
	{:else if manage !== undefined}
		<Scroll name={`connection-settings-${account.id}`} size="fill" layout="stack" gap="md">
			{@render manage({ integration: account.integration, instance: account.id, close })}
		</Scroll>
	{/if}
{/snippet}

{#snippet historyTab(account: AccountRow)}
	{@const offer = offerOf(account.integration)}
	{@const client = ctx.integration(account.id)}
	<ConnectionHistory
		{ctx}
		driver={offer?.driver ?? account.integration}
		instance={account.id}
		load={(before) => client.messages(before)}
		locale={ctx.locale}
		{t}
	/>
{/snippet}

<Stack gap="md" data-connections={scope}>
	{#if (accounts?.loading && accounts.current === undefined) || offers.loading}
		<Inline gap="sm" align="center" aria-busy="true">
			<Spinner />
			<span class="text-sm text-muted-foreground">{t('Loading…')}</span>
		</Inline>
	{:else if accounts?.error}
		<Alert.Root variant="destructive">
			<Alert.Title>{accounts.error.message}</Alert.Title>
		</Alert.Root>
	{:else if offers.error !== undefined}
		<Alert.Root variant="destructive">
			<Alert.Title>{offers.error.message}</Alert.Title>
		</Alert.Root>
	{/if}

	{#if offers.current === undefined}
		<!-- which kind each definition is comes with the offers: nothing is listed before them -->
	{:else if scope === 'personal'}
		{#if listed.length === 0}
			<EmptyState
				variant="inset"
				icon="link"
				title={empty_title ?? t('My connections')}
				hint={empty_hint ?? t('No personal connections are configured for your role.')}
			/>
		{:else}
			<Grid minimum="card" gap="md">
				{#each listed as kind (kind)}
					{@const account = rows.find((row) => row.integration === kind) ?? null}
					{@const offer = offerOf(kind)}
					{@const hasConfig = Object.keys(offer?.configuration ?? {}).length > 0 && canUpdate}
					{@const isConversation = offer?.conversation === true}
					{@const hasImportStart = (offer?.providers ?? []).some((p) => p.import_start !== undefined) && canUpdate}
					{@const hasSettings = account !== null && (hasConfig || (isConversation && canUpdate) || hasImportStart || manage !== undefined)}
					{#snippet personalSettings({ source, close, uninstall: onUninstall }: { source: IntegrationSetupProps; close: () => void; uninstall?: () => void })}
						{#if account !== null}
							{@render settingsTab(account, source, close, onUninstall)}
						{/if}
					{/snippet}
					{#snippet personalHistory()}
						{#if account !== null}
							{@render historyTab(account)}
						{/if}
					{/snippet}
					<IntegrationCard
						driver={offer?.driver ?? kind}
						tourId={'personal:' + kind}
						name={displayNameOf(kind, account?.name)}
						icon={displayIconOf(kind)}
						description={displayDescOf(kind)}
						providers={offer?.providers ?? []}
						providers_ready={!offers.loading}
						instance={account === null
							? null
							: { id: account.id, status: account.status, active: account.active }}
						client={(id) => ctx.integration(id)}
						setup={setupEntryOf(kind)}
						create={me !== null && canCreate ? () => install(kind, me) : undefined}
						on_delete={account !== null && canDelete ? () => uninstall(account) : undefined}
						on_resume={account !== null && canUpdate ? () => resume(account) : undefined}
						settings={hasSettings ? personalSettings : undefined}
						history={account !== null && isConversation ? personalHistory : undefined}
						sync_health={account !== null && canUpdate
							? () => ctx.integration_sync_health(account.id)
							: undefined}
						readonly={me === null || (!canCreate && !canUpdate)}
						locale={ctx.locale}
						{t}
					/>
				{/each}
			</Grid>
		{/if}
	{:else if listed.length === 0}
		<EmptyState
			variant="inset"
			icon="link"
			title={empty_title ?? t('Workspace connections')}
			hint={empty_hint ?? t('Choose an integration, name the account, then pair its provider.')}
		/>
	{:else}
		<Grid minimum="card" gap="md">
			{#each listed as kind (kind)}
				{@const existing = rows.filter((row) => row.integration === kind)}
				{@const offer = offerOf(kind)}
				{@const hasConfig = Object.keys(offer?.configuration ?? {}).length > 0 && admin && canUpdate}
				{@const isConversation = offer?.conversation === true}
				{@const hasImportStart = (offer?.providers ?? []).some((p) => p.import_start !== undefined) && admin && canUpdate}
				{@const hasSettings = hasConfig || (isConversation && admin && canUpdate) || hasImportStart || manage !== undefined}
				{#if existing.length > 0}
					{#each existing as account (account.id)}
						{#snippet workspaceSettings({ source, close, uninstall: onUninstall }: { source: IntegrationSetupProps; close: () => void; uninstall?: () => void })}
							{@render settingsTab(account, source, close, onUninstall)}
						{/snippet}
						{#snippet workspaceHistory()}
							{@render historyTab(account)}
						{/snippet}
						<IntegrationCard
							driver={offer?.driver ?? kind}
							name={account.name}
							icon={displayIconOf(kind)}
							description={displayDescOf(kind)}
							providers={offer?.providers ?? []}
							providers_ready={!offers.loading}
							instance={{ id: account.id, status: account.status, active: account.active }}
							client={(id) => ctx.integration(id)}
							setup={setupEntryOf(kind)}
							on_delete={admin && canDelete ? () => uninstall(account) : undefined}
							on_resume={admin && canUpdate ? () => resume(account) : undefined}
							settings={hasSettings ? workspaceSettings : undefined}
							history={isConversation ? workspaceHistory : undefined}
							sync_health={admin ? () => ctx.integration_sync_health(account.id) : undefined}
							readonly={!admin}
							locale={ctx.locale}
							{t}
						/>
					{/each}
				{:else if admin && canCreate}
					<IntegrationCard
						driver={offer?.driver ?? kind}
						name={displayNameOf(kind)}
						icon={displayIconOf(kind)}
						description={displayDescOf(kind)}
						providers={offer?.providers ?? []}
						providers_ready={!offers.loading}
						instance={null}
						client={(id) => ctx.integration(id)}
						setup={setupEntryOf(kind)}
						create={() => install(kind, null)}
						locale={ctx.locale}
						{t}
					/>
				{/if}
			{/each}
		</Grid>
	{/if}
</Stack>
