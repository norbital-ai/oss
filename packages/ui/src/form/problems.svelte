<!--
@component
What keeps a draft from being saved, beside its form's buttons: one icon with the count, and a list of the problems under
it. Its place in the row is always kept, so a refused save moves nothing; the list stays after the toast has gone.
-->
<script lang="ts">
	import { fuselage_of } from '../client/context.js';
	import type { UiContext } from '../client/contract.js';
	import { use_field_label } from '../model/context.js';
	import { msg } from '../text/messages.js';
	import type { FormState } from './form-state.svelte.js';
	import ProblemMark from './problem-mark.svelte';

	let {
		ctx,
		form,
		opens = false
	}: {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The draft whose problems are listed. */
		form: FormState;
		/** The list opens by itself on a refusal: for a form whose refusals nothing else tells (no toast). */
		opens?: boolean;
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const field_label = use_field_label(() => ctx);
	/** What the save as a whole was refused for; a field's own problem is told by that field. */
	const refusal = $derived(
		form.notice === null || form.notice.tone === 'info' ? undefined : fuselage.t(form.notice.text)
	);
	const problems = $derived([
		...(refusal === undefined ? [] : [{ at: undefined, label: undefined, text: refusal }]),
		...[...form.field_errors].map(([at, text]) => {
			const field = form.spec.fields.find(({ name }) => name === at.split('.')[0]);
			return {
				at,
				label: field && field_label(field.name, field.kind.label),
				text: fuselage.t(text)
			};
		})
	]);
	const summary = $derived(msg(fuselage, 'form.problems', { n: problems.length }));
</script>

<div
	class="relative flex h-8 min-w-16 shrink-0 items-center justify-end pointer-coarse:h-9"
	data-form-problems
>
	{#if problems.length > 0}
		<ProblemMark {problems} {summary} side="top" open={opens && refusal !== undefined} />
	{/if}
	{#if refusal !== undefined}<p class="sr-only" role="alert">{refusal}</p>{/if}
</div>
