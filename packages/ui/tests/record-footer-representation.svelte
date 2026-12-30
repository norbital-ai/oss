<script lang="ts">
	import { getContext, onDestroy } from 'svelte';
	import type { UiContext } from '../src/client/contract.js';
	import type { FormState } from '../src/form/form-state.svelte.js';
	import type { RecordView } from '../src/record/types.js';
	import type { FooterFixtureOptions } from './record-footer-harness.svelte';
	import Form from '../src/form/form.svelte';
	import Button from '../src/primitives/button/button.svelte';
	import RecordShell, { type RecordAction } from '../src/record/RecordShell.svelte';

	let { view, ctx }: { view: RecordView; ctx: UiContext } = $props();
	const fixture = getContext<FooterFixtureOptions>('test.record.footer');
	const id = $derived(view.mode === 'create' ? undefined : view.record.id);
	// Authored cleanup can still inspect the view being removed.
	onDestroy(() => {
		void view.mode;
	});
	const nativeRecordActions = $derived<readonly RecordAction[]>(
		fixture.auto_save !== undefined
			? []
			: [
					{
						key: 'native-action',
						icon: 'lucide:sparkles',
						label: 'Native action',
						run: () => {
							fixture.on_native_action?.();
						}
					}
				]
	);
</script>

{#snippet formActions(form: FormState)}
	{#if form.mode !== 'view'}
		<Button type="submit" onclick={fixture.on_form_action} data-form-action
			>Submit inside form</Button
		>
	{/if}
{/snippet}

{#snippet detail()}
	<!-- A normal authored h-full/min-height body must never push native chrome beyond the viewport. -->
	<div style="height:100%;min-height:1600px" data-long-detail>
		<p>Authored record detail</p>
		<Form
			{ctx}
			of={view.model}
			{id}
			mode={view.mode === 'create' ? 'create' : 'update'}
			values={view.mode === 'create' ? view.values : undefined}
			fields={['title', 'crew']}
			submit="Create named job"
			actions={fixture.form_actions ? formActions : undefined}
		/>
		{#if fixture.independent_form}
			<Form {ctx} of="notes" mode="create" fields={['title']} submit="Create independent note" />
		{/if}
		{#each Array.from({ length: 40 }, (_, i) => i + 1) as row (row)}
			<p>Detail row {row}</p>
		{/each}
		<p data-detail-end>End of authored detail</p>
	</div>
{/snippet}

{#snippet extraTab()}
	<div style="height:100%;min-height:1600px" data-extra-detail>
		<p>Extra authored tab</p>
		{#each Array.from({ length: 40 }, (_, i) => i + 1) as row (row)}
			<p>Extra detail row {row}</p>
		{/each}
		<p data-extra-end>End of extra detail</p>
	</div>
{/snippet}

{#snippet customHeader()}
	<nav data-custom-breadcrumb class="flex min-w-0 items-center gap-1 truncate">
		<span>Project A</span><span>/</span><span>Job J1</span>
	</nav>
{/snippet}

{#if fixture.representation === 'raw'}
	{@render detail()}
{:else}
	<RecordShell
		{ctx}
		of={view.model}
		{id}
		mode={view.mode}
		values={view.mode === 'create' ? view.values : undefined}
		title="Authored job"
		subtitle="Represented record"
		lock={fixture.lock}
		auto_save={fixture.auto_save}
		header={fixture.custom_header ? customHeader : true}
		create={fixture.create}
		footer={fixture.auto_save !== undefined ? undefined : 'Authored footer'}
		record_actions={nativeRecordActions}
		tabs={[{ name: 'extra', title: 'Extra detail', body: extraTab }]}
	>
		{#snippet children()}{@render detail()}{/snippet}
	</RecordShell>
{/if}
