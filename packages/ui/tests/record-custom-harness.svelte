<script lang="ts">
	import type { UiContext } from '../src/client/contract.js';
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import { mount_edge } from '../src/effect/index.js';
	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	import { type ModelExposure } from '../src/kinds/context.js';
	import { type ViewFuselage } from '../src/client/contract.js';
	import RecordShell from '../src/record/RecordShell.svelte';
	import Form from '../src/form/form.svelte';
	let {
		fuselage,
		catalog,
		on_reset
	}: { fuselage: ViewFuselage; catalog: Record<string, ModelExposure>; on_reset?: () => void } =
		$props();
	// svelte-ignore state_referenced_locally
	const ctx: UiContext = {
		ui: {
			fuselage: fuselage,
			kinds: {
				get catalog() {
					return catalog;
				}
			}
		}
	};
</script>

<RecordShell {ctx} of="jobs" id="j1">
	{#snippet children(view)}
		<div data-record-mode={view.mode}>
			<div data-custom-title><Form {ctx} of="jobs" id="j1" fields={['title']} {on_reset} /></div>
			<div data-custom-crew><Form {ctx} of="jobs" id="j1" fields={['crew']} /></div>
		</div>
	{/snippet}
</RecordShell>
