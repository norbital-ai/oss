<script lang="ts">
	import { Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import { mount_edge } from '../src/effect/index.js';
	import type { UiContext, ViewFuselage } from '../src/client/contract.js';
	import type { KindsHost } from '../src/kinds/context.js';
	import { Form, Field } from '../src/form/index.js';
	import type { FormState } from '../src/form/form-state.svelte.js';

	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));

	let {
		fuselage,
		catalog,
		mode,
		id,
		record,
		trackOnEdit = false,
		onForm
	}: {
		fuselage: ViewFuselage;
		catalog: NonNullable<KindsHost['catalog']>;
		mode: 'create' | 'edit';
		id?: string;
		record?: Record<string, unknown> | null;
		trackOnEdit?: boolean;
		onForm: (form: FormState) => void;
	} = $props();

	let latestDate = $state<string | null>('2026-12-19');
	export function setLatestDate(next: string | null) {
		latestDate = next;
	}
	// svelte-ignore state_referenced_locally
	const ctx: UiContext = {
		ui: {
			fuselage,
			kinds: {
				get catalog() {
					return catalog;
				}
			}
		}
	};
</script>

<Form
	{ctx}
	of="orders"
	{mode}
	{...id ? { id } : {}}
	{...record !== undefined ? { record: record as never } : {}}
	derive={{
		estimated_delivery_date: {
			fn: () => latestDate,
			enabled: (f) => (trackOnEdit ? f.mode !== 'view' : f.mode === 'create'),
			source: 'Latest batch'
		}
	}}
>
	{#snippet children(form)}
		{@const _ = onForm(form)}
		<Field {ctx} name="estimated_delivery_date" />
		<Field {ctx} name="title" />
	{/snippet}
</Form>
