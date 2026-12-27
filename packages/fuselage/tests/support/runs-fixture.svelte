<script lang="ts">
	import type { UiContext } from '@norbital-ai/ui';
	import type { ShellApi } from '../../src/shell/api-types.ts';
	import type { ShellFuselage } from '../../src/shell/runtime.ts';
	import Runs from '../../src/shell/runs/Runs.svelte';

	let {
		ctx,
		api,
		fuselage,
		t,
		admin = false,
		tab = 'automations',
		on_navigate
	}: {
		ctx: UiContext;
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		admin?: boolean;
		tab?: 'runs' | 'automations';
		on_navigate?: ((href: string) => void) | undefined;
	} = $props();

	// svelte-ignore state_referenced_locally
	let activeTab = $state<'runs' | 'automations'>(tab);
	let activeAutomation = $state<string | null>(null);
	let activeRun = $state<string | null>(null);
</script>

<Runs
	{ctx}
	{api}
	{fuselage}
	{t}
	{admin}
	tab={activeTab}
	run={activeRun}
	automation={activeAutomation}
	on_tab={(next) => {
		activeTab = next;
	}}
	on_run={(id) => {
		activeRun = id;
	}}
	on_automation={(name) => {
		activeAutomation = name;
	}}
	{on_navigate}
/>
