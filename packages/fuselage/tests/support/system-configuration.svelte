<script lang="ts">
	import type { UiContext } from '@norbital-ai/ui';
	import type { ShellApi } from '../../src/shell/api-types.ts';
	import type { ShellFuselage } from '../../src/shell/runtime.ts';
	import type { ReadCatalog } from '../../src/protocol/read-answer.ts';
	import type { SettingsTab, ShellBoot } from '../../src/shell/nav.ts';
	import type { SystemUiIntent } from '../../src/protocol/system-ui.ts';
	import type { IntegrationUi } from '../../src/shell/integration/setup.ts';
	import { view_client } from '../../src/page/view-client.ts';
	import Settings from '../../src/shell/settings/Settings.svelte';
	import People from '../../src/shell/people/People.svelte';
	let {
		api,
		fuselage,
		t,
		tab,
		workspace,
		configuration = null,
		people = false,
		integration_uis,
		read_catalog = { models: {}, queries: {} }
	}: {
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		tab: SettingsTab;
		workspace: ShellBoot['workspace'];
		configuration?: SystemUiIntent | null;
		people?: boolean;
		integration_uis?: { readonly [integration: string]: IntegrationUi };
		read_catalog?: ReadCatalog;
	} = $props();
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
	<People {ctx} {api} {fuselage} {t} locale={workspace.locale} {configuration} />
{:else}
	<Settings {ctx} {api} {fuselage} {t} {tab} {workspace} {configuration} {integration_uis} {read_catalog} />
{/if}
