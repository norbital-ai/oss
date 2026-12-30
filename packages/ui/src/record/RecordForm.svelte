<!--
@component
A record view that is one form: the record frame around the model's form, laid out by the `Section`s and `Field`s the
representation composes, or generated when it composes none. A `+representation.svelte` passes its `view` whole, which
gives the form its model, mode, row and values; every other `Form` prop passes through (its `actions` as
`form_actions`). A create opens its new record as `RecordShell` does.
@example
<RecordForm {ctx} {view} subtitle={['customer', 'due_on']}>
	<Section first name="general"><Field {ctx} name="customer" /></Section>
</RecordForm>
-->
<script lang="ts" generics="M extends ModelKey, Ctx extends UiContext = UiContext">
	import type { Snippet } from 'svelte';
	import type { Outcome, UiContext } from '../client/contract.js';
	import Form, { type FormProps } from '../form/form.svelte';
	import type { FormState } from '../form/form-state.svelte.js';
	import type { IdOf, ModelKey, RecordOf } from '../model/types.js';
	import type { RunsForProps } from '../runs/RunsFor.svelte';
	import RecordShell, {
		type RecordAction,
		type RecordHistoryConfig,
		type RecordTab
	} from './RecordShell.svelte';
	import type { RecordView } from './types.js';

	let {
		ctx,
		view,
		subtitle,
		actions,
		record_actions,
		trailing,
		tabs,
		runs,
		history,
		lock,
		form_actions,
		on_done,
		...form
	}: Omit<FormProps<M, Ctx>, 'of' | 'mode' | 'id' | 'record' | 'values' | 'actions'> & {
		/** What the representation received. */
		view: RecordView<M, Partial<RecordOf<M>> & { readonly id: IdOf<M> }>;
		/** The fields under the heading, each shown by its kind. */
		subtitle?: readonly string[];
		/** Placed in the record header. */
		actions?: Snippet;
		/** Single-record actions hoisted into the header single-lightning (`zap`) menu beside History. */
		record_actions?: readonly RecordAction[];
		/** Beside the label in the chrome. */
		trailing?: Snippet;
		/** Authored tabs after the record's own. */
		tabs?: readonly RecordTab[];
		/** Runs whose subject is this record, shown as a Runs tab. */
		runs?: readonly RunsForProps[];
		/** Related records included in the History popover. */
		history?: RecordHistoryConfig;
		/** A UI-only lock reason: the record reads, and the footer shows the lock instead of Edit. */
		lock?: string;
		/** Extra buttons beside the form's submit. */
		form_actions?: Snippet<[FormState]>;
		/** A committed or held save, in place of the default (a create opens the new record). */
		on_done?: (outcome: Outcome) => void;
	} = $props();
	const of: ModelKey = $derived(view.model);
	const record = $derived(view.mode !== 'create' ? view.record : null);
	const values = $derived(view.mode === 'create' ? view.values : {});
	const locked = $derived(lock !== undefined && record !== null);
</script>

<RecordShell
	{ctx}
	{of}
	mode={view.mode}
	{...record === null ? { values } : { id: record.id }}
	{...subtitle === undefined ? {} : { subtitle }}
	{...actions === undefined ? {} : { actions }}
	{...record_actions === undefined ? {} : { record_actions }}
	{...trailing === undefined ? {} : { trailing }}
	{...tabs === undefined ? {} : { tabs }}
	{...runs === undefined ? {} : { runs }}
	{...history === undefined ? {} : { history }}
	{...locked && lock !== undefined ? { lock } : {}}
	{...on_done === undefined ? {} : { on_done }}
>
	<Form
		{ctx}
		{of}
		mode={locked ? 'view' : view.mode}
		readonly={locked}
		size="content"
		{...record === null ? { values } : { id: record.id, record }}
		{...form_actions === undefined ? {} : { actions: form_actions }}
		{...form}
	/>
</RecordShell>
