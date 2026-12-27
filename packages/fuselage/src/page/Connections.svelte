<!--
	@component The connections a page manages, one row each, opening in place for what they did, their settings and
	their messages. One kind, never both: `scope="personal"` the member's own accounts (personal integrations, defaulting
	to `ctx.personal_connections`) or `scope="workspace"` the workspace's shared accounts (`owner = null`, the declared
	workspace integrations).
-->
<script lang="ts">
	import { Effect, Schema } from 'effect';
	import type { Snippet } from 'svelte';
	import { observe_once } from '@norbital-ai/ui/effect';
	import {
		Alert,
		EmptyState,
		Spinner
	} from '@norbital-ai/ui';
	import { Inline, Stack } from '@norbital-ai/ui/layout';
	import type { PersonalIntegrationName, WorkspaceIntegrationName } from '../decl/names.ts';
	import { ConnectionStatus } from '../decl/runtime/connection.ts';
	import IntegrationCard from './IntegrationCard.svelte';
	import { listedConnections } from './connection-fsm.ts';
	import ConnectionDetails from '../shell/integration/ConnectionDetails.svelte';
	import { shell_zh } from '../shell/i18n.ts';
	import {
		connectionLabel,
		driverIcon,
		type ConnectionContext,
		type ConnectionDetailsProps
	} from '../shell/integration/setup.ts';

	type BaseProps = {
		/** The page's Fuselage context: the viewer, their locale and the workspace's integrations. */
		ctx: ConnectionContext;
		/** Optional display overrides (name, description, icon) keyed by integration definition name. */
		labels?:
			| Readonly<
					Record<
						string,
						{ readonly name?: string; readonly description?: string; readonly icon?: string }
					>
			  >
			| undefined;
		/** The page's own controls for a connection, under its details. */
		manage?:
			| Snippet<[{ integration: string; instance: string }]>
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
		status: Schema.NullOr(ConnectionStatus),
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
					? ctx.personal_connections.filter((name) => name !== 'personal_mcp')
					: undefined)
		)
	);

	const displayNameOf = (integration: string, fallback?: string): string => {
		const override = labels?.[integration]?.name;
		if (override !== undefined && override !== '') return override;
		if (fallback !== undefined && fallback !== '') return fallback;
		const offer = offerOf(integration);
		if (offer?.title !== undefined && offer.title !== '') return t(offer.title);
		return connectionLabel(integration, offer, t);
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

	const syncHealth = (instance: string) => ctx.integration_sync_health(instance);
</script>

{#snippet connection(kind: string, account: AccountRow | null)}
	{@const offer = offerOf(kind)}
	{@const can_edit = canUpdate && (scope === 'personal' || admin)}
	{@const owner = scope === 'personal' ? me : null}
	{#snippet details(given: ConnectionDetailsProps)}
		{#if account !== null}
			<ConnectionDetails
				{...given}
				{ctx}
				page={ctx}
				connection={account}
				driver={offer?.driver ?? kind}
				configuration={offer?.configuration}
				conversation={offer?.conversation === true}
				providers={offer?.providers ?? []}
				client={ctx.integration(account.id)}
				activity={{ log: ctx.logs.list, sync: can_edit ? { health: syncHealth } : undefined }}
				ui={ctx.integration_ui(kind)}
				{can_edit}
				teams={teamOptions}
				members={memberOptions}
				translate={translate ?? ((key) => ctx.t(key))}
				locale={ctx.locale}
				{t}
			/>
			{@render manage?.({ integration: kind, instance: account.id })}
		{/if}
	{/snippet}
	<IntegrationCard
		driver={offer?.driver ?? kind}
		{...scope === 'personal' ? { tourId: 'personal:' + kind } : {}}
		name={displayNameOf(kind, account?.name)}
		icon={displayIconOf(kind)}
		description={displayDescOf(kind)}
		providers={offer?.providers ?? []}
		providers_ready={!offers.loading}
		instance={account === null
			? null
			: { id: account.id, status: account.status, active: account.active }}
		client={(id) => ctx.integration(id)}
		ui={ctx.integration_ui(kind)}
		create={account === null && canCreate && (scope === 'workspace' || me !== null)
			? () => install(kind, owner)
			: undefined}
		on_delete={account !== null && canDelete && can_edit ? () => uninstall(account) : undefined}
		on_resume={account !== null && can_edit ? () => resume(account) : undefined}
		details={account === null ? undefined : details}
		sync_health={account !== null && can_edit ? () => syncHealth(account.id) : undefined}
		readonly={scope === 'personal' ? me === null || (!canCreate && !canUpdate) : !admin}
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
			<Alert.Title>{t(accounts.error.message)}</Alert.Title>
		</Alert.Root>
	{:else if offers.error !== undefined}
		<Alert.Root variant="destructive">
			<Alert.Title>{t(offers.error.message)}</Alert.Title>
		</Alert.Root>
	{/if}

	{#if offers.current !== undefined}
		<!-- which kind each definition is comes with the offers: nothing is listed before them -->
		{#if listed.length === 0}
			<EmptyState
				variant="inset"
				icon="link"
				title={empty_title ?? t(scope === 'personal' ? 'My connections' : 'Workspace connections')}
				hint={empty_hint ??
					t(
						scope === 'personal'
							? 'No personal connections are configured for your role.'
							: 'Choose an integration, name the account, then pair its provider.'
					)}
			/>
		{:else}
			{#each listed as kind (kind)}
				{@const accounts = rows.filter((row) => row.integration === kind)}
				{#each scope === 'personal' ? accounts.slice(0, 1) : accounts as account (account.id)}
					{@render connection(kind, account)}
				{:else}
					{#if scope === 'personal' || (admin && canCreate)}{@render connection(kind, null)}{/if}
				{/each}
			{/each}
		{/if}
	{/if}
</Stack>
