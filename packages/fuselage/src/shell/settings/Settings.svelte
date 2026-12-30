<!-- Settings: Organization (`/workspace/organization/*`), Connections (`/workspace/connection/*`) and Secrets (`/workspace/secrets/*`). -->
<script lang="ts">
	import { primaryTabAnchor, tourAnchor } from '../tour-dom.ts';
	import { observe, fork } from '@norbital-ai/ui/effect';
	import { Effect, Option, Queue, Schema, Stream } from 'effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		Button,
		Combobox,
		confirm_action,
		Dialog,
		EmptyState,
		format,
		Input,
		Table,
		TableSkeleton,
		Tabs,
		type UiContext
	} from '@norbital-ai/ui';
	import type { WorkspaceThemeDataType } from '../../decl/theme.ts';
	import type { Json } from '../../decl/values.ts';
	import { read_answer } from '../../protocol/read-answer.ts';
	import type { WorkspaceRoute, ShellBoot, ShellManifest } from '../nav.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { ShellApi } from '../api-types.ts';
	import type { Act } from '../Acts.svelte';
	import Acts from '../Acts.svelte';
	import { chosenLocale } from '../i18n.ts';
	import {
		connectionKind,
		workspaceChoice,
		workspaceConnection,
		type ConnectionKind,
		type IntegrationUi
	} from '../integration/setup.ts';
	import type { SystemUiIntent } from '../../protocol/system-ui.ts';
	import DetailSheet from '../DetailSheet.svelte';
	import SecretInput from '../SecretInput.svelte';
	import Integrations from '../integration/Integrations.svelte';
	import Alerts from '../command-center/Alerts.svelte';
	import Skills from './Skills.svelte';
	import Teams from './Teams.svelte';
	import GeneralSettings from './GeneralSettings.svelte';
	import ThemeSettings from './ThemeSettings.svelte';
	import RetentionSettings from './RetentionSettings.svelte';
	import AccessSettings from './AccessSettings.svelte';
	import AssistantSettings from './AssistantSettings.svelte';
	import Policies from './Policies.svelte';
	import SystemPage from '../SystemPage.svelte';
	import organizationBanner from '../assets/banners/organization.jpg';
	import integrationsBanner from '../assets/banners/integrations.jpg';
	import secretsBanner from '../assets/banners/secrets.jpg';

	type SettingsRoute = Extract<WorkspaceRoute, { kind: 'organization' | 'connection' | 'secrets' }>;
	type SettingsModule = SettingsRoute['kind'];

	let {
		ctx,
		api,
		fuselage,
		t,
		route,
		on_navigate,
		workspace,
		manifest_workspace = undefined,
		has_foundry = false,
		on_preview_policy = undefined,
		on_logo_change = undefined,
		on_theme_change = undefined,
		read_catalog,
		integration_uis,
		tourPanel = null,
		configuration = null
	}: {
		ctx: UiContext;
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		route: SettingsRoute;
		on_navigate: (href: string, replace?: boolean) => void;
		workspace: ShellBoot['workspace'];
		manifest_workspace?: ShellManifest['workspace'] | undefined;
		has_foundry?: boolean;
		on_preview_policy?: ((policy: string) => void) | undefined;
		on_logo_change?: ((logo: string | null) => void) | undefined;
		on_theme_change?: ((theme: WorkspaceThemeDataType | null) => void) | undefined;
		read_catalog: ShellBoot['read_catalog'];
		/** What each integration draws of its own (`IntegrationUi`), by definition; Fuselage's otherwise. */
		integration_uis?: { readonly [integration: string]: IntegrationUi } | undefined;
		tourPanel?: { panel: 'envoys' | 'connections' } | null;
		configuration?: SystemUiIntent | null;
	} = $props();

	const settingsUid = $props.id();
	const secretInputId = `fuselage-secret-value-${settingsUid}`;
	const module = $derived(route.kind);
	const TITLES: { readonly [k in SettingsModule]: string } = {
		organization: 'Organization',
		connection: 'Connections',
		secrets: 'Secrets'
	};
	const ICONS: { readonly [k in SettingsModule]: string } = {
		organization: 'concept:workspace',
		connection: 'concept:integrations',
		secrets: 'lucide:key-round'
	};
	const DESCRIPTIONS: { readonly [k in SettingsModule]: string } = {
		organization:
			'Workspace identity, branding, access, retention, policies and assistant controls.',
		connection:
			'External tools, messaging channels, skills, envoys, and API keys for this workspace.',
		secrets: 'Write-only values the workspace source reads by name.'
	};
	const BANNERS: { readonly [k in SettingsModule]: string } = {
		organization: organizationBanner,
		connection: integrationsBanner,
		secrets: secretsBanner
	};
	const WORKSPACE_CONNECTION_KINDS: readonly ConnectionKind[] = ['integration', 'channel', 'mcp'];
	const kindSlug = (kind: ConnectionKind): 'integrations' | 'channels' | 'mcp' =>
		kind === 'integration' ? 'integrations' : kind === 'channel' ? 'channels' : 'mcp';
	let invalidate: (() => void) | undefined;
	const settings = observe(() => {
		const owner = api,
			source = fuselage,
			catalog = read_catalog;
		const revisions = { sys_integration: { fields: ['revision'] } };
		const requested = Stream.callback<void>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const refresh = () => {
						Queue.offerUnsafe(queue, undefined);
					};
					invalidate = refresh;
					refresh();
					return refresh;
				}),
				(refresh) =>
					Effect.sync(() => {
						if (invalidate === refresh) invalidate = undefined;
					})
			)
		);
		return Stream.merge(
			requested,
			source
				.observe(
					{ read: { m: 'view', a: [revisions] } },
					Schema.suspend(() => read_answer(catalog, revisions))
				)
				.pipe(Stream.map(() => undefined))
		).pipe(Stream.switchMap(() => Stream.fromEffect(owner.settings())));
	});
	const s = $derived(settings.current ?? null);
	/** The kinds of connection this workspace can hold or holds: each is a tab. */
	const connectionTabs = $derived(
		s === null
			? []
			: WORKSPACE_CONNECTION_KINDS.filter(
					(kind) =>
						s.integrations.some((d) => workspaceChoice(d) && connectionKind(d) === kind) ||
						s.instances.some(
							(i) =>
								workspaceConnection(i) &&
								connectionKind(s.integrations.find((d) => d.name === i.integration)) === kind
						)
				)
	);
	const defaultConnectionTab = $derived(
		connectionTabs[0] !== undefined ? kindSlug(connectionTabs[0]) : 'envoys'
	);
	watch([() => route, () => s, () => defaultConnectionTab], ([currentRoute, loaded, fallback]) => {
		if (loaded === null) return;
		if (currentRoute.kind === 'connection' && currentRoute.sub.kind === 'root') {
			on_navigate(`/workspace/connection/${fallback}`, true);
		}
	});
	let mutationError = $state<string | null>(null);
	const error = $derived(mutationError ?? settings.error?.message ?? null);
	// Invalidation switches only the inner read, keeping the open integration sheet mounted while it refreshes.
	const load = () =>
		Effect.suspend(() => (invalidate === undefined ? settings.refetch() : Effect.sync(invalidate)));
	/** One settings verb; the page re-reads after it. The answer's value (a new key) is returned. */
	const op = (name: string, input: { [key: string]: Json | undefined }) =>
		Effect.gen(function* () {
			mutationError = null;
			const body = Object.fromEntries(
				Object.entries(input).flatMap(([key, value]): [string, Json][] =>
					value === undefined ? [] : [[key, value]]
				)
			);
			const result = yield* Effect.result(api.settings_op(name, body));
			if (result._tag === 'Failure') {
				mutationError = result.failure.message;
				return undefined;
			}
			yield* load();
			return result.success;
		});
	const inspectPolicy = (name: string) =>
		on_navigate(`/workspace/organization/policies/${encodeURIComponent(name)}`);
	const when = (v: Json | undefined) =>
		typeof v === 'string' && v !== ''
			? format({ kind: 'instant' }, v, { locale: fuselage.locale })
			: '—';
	const teams = $derived((s?.teams ?? []).map((r) => ({ value: r.id, label: r.name })));

	// ── rows: the settings read projected per table ──
	const teamName = (id: string | null) => s?.teams.find((x) => x.id === id)?.name ?? '';
	const keys = $derived(
		(s?.keys ?? []).map((k) => ({
			id: k.id,
			name: k.name,
			prefix: `nbk_${k.prefix}_…`,
			team: teamName(k.team),
			created_at: k.created_at,
			last_used_at: k.last_used_at || null,
			revoked: k.revoked_at !== null
		}))
	);
	const secrets = $derived(
		(s?.secrets ?? []).map((x) => ({
			id: x.name,
			label: t(x.label),
			name: x.name,
			status: x.set === null ? t('unknown') : x.set ? t('set') : t('unset'),
			set: x.set
		}))
	);

	// ── each row's actions: its table column and its detail sheet ──
	type Key = (typeof keys)[number];
	type Secret = (typeof secrets)[number];
	const keyActs = (k: Key): Act[] =>
		k.revoked
			? []
			: [
					{ label: t('Rotate'), run: () => fork(rotate(k.id)) },
					{
						label: t('Revoke'),
						run: () =>
							fork(
								confirm_action({
									title: t('Revoke the key {name}? Programs using it stop at once.').replace(
										'{name}',
										k.name
									),
									confirm_label: t('Revoke'),
									cancel_label: t('Cancel'),
									destructive: true
								}).pipe(
									Effect.flatMap((confirmed) =>
										confirmed ? op('revokeKey', { id: k.id }) : Effect.void
									)
								)
							),
						variant: 'destructive'
					}
				];
	const secretActs = (x: Secret): Act[] =>
		x.set === true
			? [{ label: t('Clear'), run: () => fork(op('clearSecret', { name: x.name })) }]
			: [];

	// ── the open row (URL-backed sheet) and the create dialog ──
	let secretValue = $state('');
	const openKeyId = $derived(
		route.kind === 'connection' && route.sub.kind === 'api_keys' ? (route.sub.id ?? null) : null
	);
	const openSecretId = $derived(route.kind === 'secrets' ? (route.name ?? null) : null);
	watch(
		() => openSecretId,
		() => {
			secretValue = '';
		}
	);
	type KeyDialog =
		| { readonly kind: 'form'; keyName: string; keyTeam: string; submitting: boolean }
		| { readonly kind: 'issued'; readonly key: string };
	/** API key issuance or one-time display of a newly issued/rotated key. */
	let keyDialog = $state<KeyDialog | null>(null);
	const Issued = Schema.Struct({ key: Schema.String });
	/** `issueKey` and `rotateKey` answer the new key, shown once. */
	const keyOf = (v: Json | undefined) =>
		Option.getOrNull(Option.map(Schema.decodeUnknownOption(Issued)(v), (answer) => answer.key));
	function create(): void {
		if (keyDialog?.kind !== 'form' || keyDialog.submitting) return;
		const { keyName, keyTeam } = keyDialog;
		keyDialog.submitting = true;
		fork(
			op('issueKey', { name: keyName, team: keyTeam || null }).pipe(
				Effect.tap((v) =>
					Effect.sync(() => {
						const key = v === undefined ? null : keyOf(v);
						if (key !== null) keyDialog = { kind: 'issued', key };
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (keyDialog?.kind === 'form') keyDialog.submitting = false;
					})
				)
			)
		);
	}
	const rotate = Effect.fn('Settings.rotate')(function* (id: string) {
		const key = keyOf(yield* op('rotateKey', { id }));
		if (key !== null) {
			keyDialog = { kind: 'issued', key };
		}
	});
	function closeDialog(): void {
		keyDialog = null;
	}

	watch(
		() => tourPanel,
		(intent) => {
			if (!intent) return;
			const target =
				intent.panel === 'envoys'
					? '/workspace/connection/envoys'
					: `/workspace/connection/${defaultConnectionTab}`;
			on_navigate(target, true);
		}
	);
	let configured = $state<string | null>(null);
	watch([() => configuration, () => s], ([intent, loaded]) => {
		if (intent === null || loaded === null || configured === intent.key) return;
		configured = intent.key;
		const request = intent.request;
		const kindOf = (integration: string | undefined) =>
			connectionKind(loaded.integrations.find((d) => d.name === integration));
		const managed =
			request.capability === 'integration.manage'
				? loaded.instances.find(
						(instance) => instance.id === request.record && workspaceConnection(instance)
					)
				: undefined;
		if (managed !== undefined) {
			on_navigate(
				`/workspace/connection/${kindSlug(kindOf(managed.integration))}/${encodeURIComponent(managed.id)}`,
				true
			);
		} else if (request.capability === 'integration.create') {
			const slug =
				'integration' in request ? kindSlug(kindOf(request.integration)) : defaultConnectionTab;
			if (route.kind !== 'connection' || route.sub.kind !== slug)
				on_navigate(`/workspace/connection/${slug}`, true);
		} else if (request.capability === 'api_key.create') {
			keyDialog = { kind: 'form', keyName: '', keyTeam: '', submitting: false };
		} else if (request.capability === 'api_key.manage') {
			on_navigate(`/workspace/connection/api-keys/${encodeURIComponent(request.record)}`, true);
		} else if (request.capability === 'secret.set') {
			on_navigate(`/workspace/secrets/${encodeURIComponent(request.record)}`, true);
		}
	});
</script>

{#snippet at({ value }: { row: object; value: unknown })}<time class="tabular-nums"
		>{when(typeof value === 'string' ? value : null)}</time
	>{/snippet}
{#snippet keyCell({ row }: { row: Key; value: unknown })}<Acts
		acts={keyActs(row)}
		more={t('More actions')}
	/>{/snippet}
{#snippet secretCell({ row }: { row: Secret; value: unknown })}<Acts
		acts={secretActs(row)}
		more={t('More actions')}
	/>{/snippet}
{#snippet mono({ value }: { row: object; value: unknown })}<code class="font-mono text-xs"
		>{String(value ?? '')}</code
	>{/snippet}

<SystemPage
	name={`settings-${module}`}
	title={t(TITLES[module])}
	icon={ICONS[module]}
	banner={BANNERS[module]}
	description={t(DESCRIPTIONS[module])}
	{error}
	bounded
>
	{#if s === null}
		<div role="status" aria-busy="true" aria-label={t('Loading…')}>
			<TableSkeleton />
		</div>
	{:else if route.kind === 'organization'}
		{@const orgSub = route.sub}
		{@const orgTab = orgSub?.kind ?? 'general'}
		{#snippet generalTab()}
			<GeneralSettings {api} {fuselage} {t} {workspace} {manifest_workspace} {on_logo_change} />
		{/snippet}
		{#snippet appearanceTab()}
			<ThemeSettings
				{t}
				savedTheme={s.theme}
				on_save={(input) => op('set_theme', input)}
				{on_theme_change}
			/>
		{/snippet}
		{#snippet billingTab()}
			{#if workspace.billing !== undefined}
				{@const embedded = `${workspace.billing}${workspace.billing.includes('?') ? '&' : '?'}embed=1`}
				<div class="flex h-full min-h-0 flex-1 flex-col">
					<iframe
						src={embedded}
						title={t('Billing')}
						class="h-full min-h-0 w-full flex-1 border-0 bg-transparent"
					></iframe>
				</div>
			{/if}
		{/snippet}
		{#snippet assistantTab()}
			<AssistantSettings
				{api}
				{t}
				locale={fuselage.locale}
				settings={s}
				{manifest_workspace}
				on_op={op}
				{on_navigate}
				on_inspect_policy={inspectPolicy}
			/>
		{/snippet}
		{#snippet accessTab()}
			<AccessSettings
				{t}
				locale={fuselage.locale}
				{workspace}
				{manifest_workspace}
				settings={s}
				on_op={op}
				on_inspect_policy={inspectPolicy}
			/>
		{/snippet}
		{#snippet retentionTab()}
			<RetentionSettings
				{api}
				{t}
				locale={fuselage.locale}
				{workspace}
				retention={s.retention}
				on_save={(input) => op('set_retention', input)}
			/>
		{/snippet}
		{#snippet notificationsTab()}
			<Alerts {api} {t} locale={chosenLocale(workspace.locale)} />
		{/snippet}
		{#snippet teamsTab()}
			<Teams
				{ctx}
				{fuselage}
				{t}
				settings={s}
				selected={orgSub?.kind === 'teams' ? (orgSub.id ?? null) : null}
				on_select={(id) =>
					on_navigate(
						id === null
							? '/workspace/organization/teams'
							: `/workspace/organization/teams/${encodeURIComponent(id)}`
					)}
				on_inspect_policy={inspectPolicy}
				reload={load}
			/>
		{/snippet}
		{#snippet policiesTab()}
			<Policies
				{ctx}
				{t}
				policies={s.policy_catalogue}
				selected={orgSub?.kind === 'policies' ? (orgSub.name ?? null) : null}
				{has_foundry}
				{on_preview_policy}
				{on_navigate}
			/>
		{/snippet}
		<div class="contents" {@attach tourAnchor('organization', '[role="tab"][id$="-tab-general"]')}>
			<Tabs
				class="min-h-0 flex-1"
				value={orgTab}
				on_value_change={(next) => on_navigate(`/workspace/organization/${next}`)}
				tabs={[
					{ name: 'general', title: t('General'), icon: 'concept:workspace', body: generalTab },
					{
						name: 'appearance',
						title: t('Appearance'),
						icon: 'lucide:palette',
						body: appearanceTab
					},
					...(workspace.billing !== undefined
						? [{ name: 'billing', title: t('Billing'), icon: 'lucide:receipt', body: billingTab }]
						: []),
					{ name: 'assistant', title: t('Assistant'), icon: 'concept:agents', body: assistantTab },
					{
						name: 'notifications',
						title: t('Notifications'),
						icon: 'lucide:bell-ring',
						body: notificationsTab
					},
					{ name: 'access', title: t('Access'), icon: 'lucide:shield-check', body: accessTab },
					{
						name: 'retention',
						title: t('Data retention'),
						icon: 'lucide:history',
						body: retentionTab
					},
					{ name: 'teams', title: t('Teams'), icon: 'lucide:users', body: teamsTab },
					{ name: 'policies', title: t('Policies'), icon: 'lucide:shield', body: policiesTab }
				]}
			/>
		</div>
	{:else if route.kind === 'connection'}
		{@const connSub = route.sub}
		{@const activeConnTab =
			connSub.kind === 'root'
				? defaultConnectionTab
				: connSub.kind === 'api_keys'
					? 'api-keys'
					: connSub.kind}
		{#snippet connectionsOf(show: ConnectionKind)}
			{@const slug = kindSlug(show)}
			<Integrations
				{ctx}
				{show}
				configuration={activeConnTab === slug ? configuration : null}
				{api}
				{fuselage}
				{t}
				settings={s}
				locale={chosenLocale(workspace.locale)}
				{integration_uis}
				item={connSub.kind === slug ? connSub.item : undefined}
				base_path={`/workspace/connection/${slug}`}
				{on_navigate}
				on_inspect_policy={inspectPolicy}
				reload={load}
			/>
		{/snippet}
		{#snippet channelsTab()}{@render connectionsOf('channel')}{/snippet}
		{#snippet integrationsTab()}{@render connectionsOf('integration')}{/snippet}
		{#snippet mcpTab()}{@render connectionsOf('mcp')}{/snippet}
		{#snippet envoysTab()}
			<Integrations
				{ctx}
				show="envoys"
				{configuration}
				{api}
				{fuselage}
				{t}
				settings={s}
				locale={chosenLocale(workspace.locale)}
				{integration_uis}
				item={connSub.kind === 'envoys' ? connSub.item : undefined}
				base_path="/workspace/connection/envoys"
				{on_navigate}
				on_inspect_policy={inspectPolicy}
				reload={load}
			/>
		{/snippet}
		{#snippet skillsTab()}
			<Skills
				{ctx}
				{api}
				{fuselage}
				{t}
				scope="workspace"
				at={connSub.kind === 'skills' ? connSub.at : undefined}
				{on_navigate}
				settings={s}
				locale={chosenLocale(workspace.locale)}
				reload={load}
			/>
		{/snippet}
		{#snippet keysTab()}
			<Table
				{ctx}
				of={keys}
				key="keys"
				chrome="integrated"
				on_open={(k) => on_navigate(`/workspace/connection/api-keys/${encodeURIComponent(k.id)}`)}
				toolbar={{
					title: t('API keys'),
					description: t('Keys for programmatic access. A new key is shown once.'),
					new: () => (keyDialog = { kind: 'form', keyName: '', keyTeam: '', submitting: false })
				}}
				columns={[
					{ field: 'name', label: t('Name') },
					{ field: 'prefix', label: t('Key'), cell: mono },
					{ field: 'team', label: t('Team') },
					{ field: 'created_at', label: t('Created'), cell: at },
					{ field: 'last_used_at', label: t('Last used'), cell: at },
					{ field: 'revoked', label: t('Revoked') },
					{ field: 'id', label: t('Actions'), hide: 'narrow', cell: keyCell }
				]}
			>
				{#snippet empty()}
					<EmptyState
						variant="inset"
						icon="link"
						title={t('No API keys yet.')}
						hint={t('Issue a key so a team can call this workspace.')}
					/>
				{/snippet}
			</Table>
		{/snippet}
		<div
			class="contents"
			{@attach primaryTabAnchor('integrations')}
			{@attach tourAnchor('shared', `[role="tab"][id$="-tab-${defaultConnectionTab}"]`)}
		>
			<Tabs
				class="min-h-0 flex-1"
				value={activeConnTab}
				on_value_change={(value) =>
					on_navigate(
						value === 'skills'
							? '/workspace/connection/skills/system'
							: `/workspace/connection/${value}`
					)}
				orientation="horizontal"
				tabs={[
					...connectionTabs.map((kind) =>
						kind === 'integration'
							? {
									name: 'integrations',
									title: t('Integrations'),
									icon: 'concept:integrations',
									body: integrationsTab
								}
							: kind === 'channel'
								? {
										name: 'channels',
										title: t('Channels'),
										icon: 'lucide:messages-square',
										body: channelsTab
									}
								: { name: 'mcp', title: t('MCP'), icon: 'lucide:plug-zap', body: mcpTab }
					),
					...(workspace.skills === true
						? [{ name: 'skills', title: t('Skills'), icon: 'lucide:package', body: skillsTab }]
						: []),
					{ name: 'envoys', title: t('Envoys'), icon: 'lucide:bot', body: envoysTab },
					{ name: 'api-keys', title: t('API keys'), icon: 'lucide:key-round', body: keysTab }
				]}
			/>
		</div>
	{:else if route.kind === 'secrets'}
		<Table
			{ctx}
			of={secrets}
			key="secrets"
			chrome="integrated"
			on_open={(x) => on_navigate(`/workspace/secrets/${encodeURIComponent(x.name)}`)}
			toolbar={{
				title: t('Secrets'),
				description: t('Values are write-only: open a secret to set it.')
			}}
			columns={[
				{ field: 'label', label: t('Name') },
				{ field: 'name', label: t('Variable'), cell: mono },
				{ field: 'status', label: t('Status') },
				{ field: 'id', label: t('Actions'), hide: 'narrow', cell: secretCell }
			]}
		>
			{#snippet empty()}
				<EmptyState
					variant="inset"
					icon="lock"
					title={t('No secrets')}
					hint={t('The workspace declares no secrets.')}
				/>
			{/snippet}
		</Table>
	{/if}
</SystemPage>

<!-- the open row's sheet -->
{#if openKeyId !== null && s !== null}
	{@const k = keys.find((x) => x.id === openKeyId)}
	{#if k !== undefined}
		<DetailSheet
			{ctx}
			memory="setting"
			title={k.name}
			acts={keyActs(k)}
			on_close={() => on_navigate('/workspace/connection/api-keys')}
			fields={[
				{ label: t('Key'), value: k.prefix },
				{ label: t('Team'), value: k.team },
				{ label: t('Created'), value: when(k.created_at) },
				{ label: t('Last used'), value: when(k.last_used_at) },
				{ label: t('Status'), value: k.revoked ? t('revoked') : t('active') }
			]}
		/>
	{/if}
{:else if openSecretId !== null && s !== null}
	{@const x = secrets.find((y) => y.id === openSecretId)}
	{#if x !== undefined}
		<DetailSheet
			{ctx}
			memory="setting"
			title={x.label}
			acts={secretActs(x)}
			on_close={() => on_navigate('/workspace/secrets')}
			fields={[
				{ label: t('Variable'), value: x.name },
				{ label: t('Status'), value: x.status }
			]}
		>
			<form
				class="flex flex-col gap-1"
				onsubmit={(e) => {
					e.preventDefault();
					fork(
						op('setSecret', { name: x.name, value: secretValue }).pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									secretValue = '';
								})
							)
						)
					);
				}}
			>
				<label for={secretInputId} class="text-meta text-sm">{t('New value')}</label>
				<div class="flex flex-wrap items-start gap-2">
					<div class="min-w-48 flex-1">
						{#key openSecretId}
							<SecretInput
								id={secretInputId}
								class="h-8"
								autocomplete="off"
								required
								bind:value={secretValue}
								{t}
							/>
						{/key}
					</div>
					<Button type="submit" disabled={secretValue === ''}>{t('Set')}</Button>
				</div>
			</form>
		</DetailSheet>
	{/if}
{/if}
<!-- The API key secret is shown once. -->
<Dialog.Root
	open={keyDialog !== null}
	on_open_change={(o) => {
		if (!o) closeDialog();
	}}
>
	<Dialog.Content class="max-w-md">
		<Dialog.Header>
			<Dialog.Title>{t('Issue key')}</Dialog.Title>
			{#if keyDialog?.kind === 'issued'}
				<Dialog.Description>{t('Copy this key now; it is not shown again:')}</Dialog.Description>
			{/if}
		</Dialog.Header>
		{#if keyDialog?.kind === 'issued'}
			<Input readonly value={keyDialog.key} class="font-mono" aria-label={t('API key')} />
			<Dialog.Footer><Button onclick={closeDialog}>{t('Done')}</Button></Dialog.Footer>
		{:else if keyDialog?.kind === 'form' && s !== null}
			{@const dialogForm = keyDialog}
			<form
				class="flex flex-col gap-3"
				onsubmit={(e) => {
					e.preventDefault();
					create();
				}}
			>
				<Input
					class="h-8"
					placeholder={t('Key name')}
					aria-label={t('Key name')}
					required
					bind:value={dialogForm.keyName}
				/>
				<Combobox
					clearable
					placeholder={t('No team')}
					aria-label={t('Team')}
					options={teams}
					value={dialogForm.keyTeam || null}
					on_change={(v) => (dialogForm.keyTeam = v ?? '')}
				/>
				{#if error !== null}<p role="alert" class="text-sm text-destructive">{error}</p>{/if}
				<Dialog.Footer>
					<Button variant="outline" onclick={closeDialog}>{t('Cancel')}</Button>
					<Button type="submit" disabled={dialogForm.submitting}>{t('Issue key')}</Button>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
