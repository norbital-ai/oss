<script lang="ts">
	import type { UiContext } from '@norbital-ai/ui';
	import type { ShellApi } from '../../src/shell/api-types.ts';
	import type { ShellFuselage } from '../../src/shell/runtime.ts';
	import type { ReadCatalog } from '../../src/protocol/read-answer.ts';
	import {
		route as parseRoute,
		type ShellBoot,
		type ShellManifest,
		type WorkspaceRoute
	} from '../../src/shell/nav.ts';
	import type { SystemUiIntent } from '../../src/protocol/system-ui.ts';
	import type { IntegrationUi } from '../../src/shell/integration/setup.ts';
	import { view_client } from '../../src/page/view-client.ts';
	import Settings from '../../src/shell/settings/Settings.svelte';
	import People from '../../src/shell/people/People.svelte';

	type SettingsRoute = Extract<WorkspaceRoute, { kind: 'organization' | 'connection' | 'secrets' }>;

	const FIXTURE_MANIFEST: ShellManifest = {
		workspace: { tz: 'UTC', locale: 'en' },
		apps: {},
		groups: {},
		policies: {},
		automations: {},
		integrations: {},
		secrets: {},
		models: {}
	};

	let {
		api,
		fuselage,
		t,
		route,
		on_navigate,
		workspace,
		manifest_workspace = undefined,
		has_foundry = false,
		on_logo_change = undefined,
		configuration = null,
		people = false,
		people_tab = 'members',
		integration_uis,
		read_catalog = { models: {}, queries: {} }
	}: {
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		route: SettingsRoute;
		on_navigate?: ((href: string, replace?: boolean) => void) | undefined;
		workspace: ShellBoot['workspace'];
		manifest_workspace?: ShellManifest['workspace'] | undefined;
		has_foundry?: boolean;
		on_logo_change?: ((logo: string | null) => void) | undefined;
		configuration?: SystemUiIntent | null;
		people?: boolean;
		people_tab?: 'members' | 'invitations';
		integration_uis?: { readonly [integration: string]: IntegrationUi };
		read_catalog?: ReadCatalog;
	} = $props();

	// Track in-fixture navigation between Settings sub-routes so clicking tabs works cleanly.
	// svelte-ignore state_referenced_locally
	let activeRoute = $state<SettingsRoute>(route);
	$effect(() => {
		activeRoute = route;
	});
	// svelte-ignore state_referenced_locally
	let activePeopleTab = $state<'members' | 'invitations'>(people_tab);
	$effect(() => {
		activePeopleTab = people_tab;
	});

	const navigate = (href: string, replace?: boolean): void => {
		on_navigate?.(href, replace);
		const parsed = parseRoute(FIXTURE_MANIFEST, new URL(href, 'http://fixture.test'));
		if (
			parsed.kind === 'workspace' &&
			(parsed.route.kind === 'organization' ||
				parsed.route.kind === 'connection' ||
				parsed.route.kind === 'secrets')
		) {
			activeRoute = parsed.route;
		} else if (
			parsed.kind === 'workspace' &&
			parsed.route.kind === 'command_center' &&
			parsed.route.sub.kind === 'people'
		) {
			activePeopleTab = parsed.route.sub.tab?.kind ?? 'members';
		}
	};

	// The mounted fixture owns one native shell client for its whole lifetime; its controls read through the shell's view client.
	// svelte-ignore state_referenced_locally
	const view = view_client(fuselage, read_catalog, fuselage.catalog);
	const ctx: UiContext = {
		ui: {
			fuselage: view,
			kinds: {
				get catalog() {
					return fuselage.catalog;
				},
				get locale() {
					return workspace.locale;
				},
				get zone() {
					return workspace.tz;
				}
			}
		}
	};
</script>

{#if people}
	<People
		{ctx}
		{api}
		{fuselage}
		{t}
		sub={{ kind: activePeopleTab }}
		on_navigate={navigate}
		locale={workspace.locale}
		{configuration}
	/>
{:else}
	<Settings
		{ctx}
		{api}
		{fuselage}
		{t}
		route={activeRoute}
		on_navigate={navigate}
		{workspace}
		{manifest_workspace}
		{has_foundry}
		{on_logo_change}
		{configuration}
		{integration_uis}
		{read_catalog}
	/>
{/if}
