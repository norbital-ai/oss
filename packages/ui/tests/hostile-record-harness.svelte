<script lang="ts">
	// A record page of one width: the header (title, subtitle, pill), a long tab strip, a titled section and the child
	// grid under it, each holding one hostile value.
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import { mount_edge } from '../src/effect/index.js';
	import type { UiContext, ViewFuselage } from '../src/client/contract.js';
	import type { KindsHost } from '../src/kinds/context.js';
	import RecordShell from '../src/record/RecordShell.svelte';

	let {
		fuselage,
		catalog,
		value,
		width,
		mode
	}: {
		fuselage: ViewFuselage;
		catalog: NonNullable<KindsHost['catalog']>;
		value: string;
		width: number;
		mode: 'view' | 'edit';
	} = $props();
	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = {
		ui: {
			get fuselage() {
				return fuselage;
			},
			kinds: {
				get catalog() {
					return catalog;
				},
				query: (request) => fuselage.query(request)
			}
		}
	};
</script>

{#snippet tab()}<p>{value}</p>{/snippet}
{#snippet actions()}<button type="button">Approve</button>{/snippet}

<div style="width:{width}px;height:720px" data-part="record-{mode}">
	<RecordShell
		{ctx}
		of="jobs"
		id="j1"
		{mode}
		subtitle={['note', 'total']}
		badge={value}
		hint={value}
		footer={value}
		{actions}
		sections={[{ name: 'main', title: value, hint: value, fields: ['title', 'note', 'total'] }]}
		tabs={['one', 'two', 'three', 'four', 'five', 'six'].map((name) => ({
			name,
			title: value,
			body: tab
		}))}
	/>
</div>
