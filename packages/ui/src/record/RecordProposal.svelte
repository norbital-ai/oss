<!--
@component
A proposed create or update in the record's own form: its representation, else the generated one, opened on the proposed
values (an update's over the stored record) and free to edit. The form saves nothing and keeps no draft: its host reads
the write with `record_proposal`, takes the form from `on_form`, and sends the row `form.propose()` answers.
@example
<RecordProposal {ctx} {proposal} on_form={(form) => (shown = form)} />
-->
<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import type { FormState } from '../form/form-state.svelte.js';
	import Problems from '../form/problems.svelte';
	import type { ProposedRecord } from '../form/proposal.js';
	import StructuredData from '../kinds/structured-data.svelte';
	import { provide_model } from '../model/context.js';
	import { ui_text } from '../primitives/utils.js';
	import RecordShell from './RecordShell.svelte';

	let {
		ctx,
		proposal,
		on_form
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The write, as `record_proposal` read it; another one is another mount. */
		proposal: ProposedRecord;
		/** The form, once the record is read. */
		on_form: (form: FormState) => void;
	} = $props();
	provide_model(() => proposal.model);
	const text = ui_text();
	let form = $state.raw<FormState | null>(null);
	const shown = $derived({
		values: proposal.values,
		children: proposal.children,
		on_form(next: FormState) {
			form = next;
			on_form(next);
		}
	});
	/** What is written with the form though it has no field for it: a new record's own id is no news. */
	const beyond = $derived(
		Object.fromEntries(Object.entries(form?.beyond ?? {}).filter(([name]) => name !== 'id'))
	);
</script>

<div class="grid min-w-0 gap-2" style:--sheet-gutter="0px" data-record-proposal={proposal.model}>
	{#if proposal.mode === 'create'}<RecordShell
			{ctx}
			of={proposal.model}
			mode="create"
			values={proposal.values}
			header={false}
			proposal={shown}
		/>{:else}<RecordShell
			{ctx}
			of={proposal.model}
			mode="edit"
			id={proposal.id}
			header={false}
			proposal={shown}
		/>{/if}
	{#if Object.keys(beyond).length > 0}<section class="grid gap-1" data-proposal-beyond>
			<p class="text-label">{text('proposalBeyond')}</p>
			<StructuredData {ctx} value={beyond} name={text('proposalBeyond')} frame={false} />
		</section>{/if}
	{#if form !== null && (form.field_errors.size > 0 || form.notice !== null)}<div
			class="flex justify-end"
		>
			<Problems {ctx} {form} opens />
		</div>{/if}
</div>
