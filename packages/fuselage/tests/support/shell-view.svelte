<script lang="ts">
	import type { UiContext } from '@norbital-ai/ui';
	import type { ShellApi } from '../../src/shell/api-types.ts';
	import type { ShellFuselage } from '../../src/shell/runtime.ts';
	import { view_client } from '../../src/page/view-client.ts';
	import Runs from '../../src/shell/runs/Runs.svelte';
	import Audit from '../../src/shell/audit/Audit.svelte';
	import Inbox from '../../src/shell/inbox/Inbox.svelte';
	let {
		api,
		fuselage,
		t,
		view,
		on_request = () => {}
	}: {
		api: ShellApi;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		view: 'runs' | 'audit' | 'inbox';
		on_request?: (id: string | null) => void;
	} = $props();
	// svelte-ignore state_referenced_locally
	const ui = view_client(fuselage, {}, {});
	const ctx: UiContext = { ui: { fuselage: ui, kinds: { locale: 'en', get zone() { return fuselage.tz; } } } };
</script>

{#if view === 'runs'}
	<Runs {ctx} {api} {fuselage} {t} on_run={() => {}} />
{:else if view === 'audit'}
	<Audit {ctx} {api} {t} admin locale="en" catalog={fuselage.catalog} />
{:else}
	<Inbox {ctx} {fuselage} {t} request={null} {on_request} />
{/if}
