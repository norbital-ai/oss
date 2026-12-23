<!--
@component
What keeps a draft from being saved, beside its form's buttons: one icon with the count, and a list of the problems under
it. Its place in the row is always kept, so a refused save moves nothing; the list stays after the toast has gone.
-->
<script lang="ts">
	import { fuselage_of } from '../client/context.js';
	import type { UiContext } from '../client/contract.js';
	import { use_field_label } from '../model/context.js';
	import Icon from '../primitives/icon/iconify.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import { msg } from '../text/messages.js';
	import type { FormState } from './form-state.svelte.js';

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
	class="relative flex h-8 min-w-16 shrink-0 items-center justify-end pointer-coarse:h-11"
	data-form-problems
>
	{#if problems.length > 0}
		<Popover.Root open={opens && refusal !== undefined}>
			<Popover.Trigger
				type="button"
				class="text-destructive hover:bg-accent focus-visible:ring-ring inline-flex h-8 items-center justify-center gap-1 rounded-sm px-1.5 text-sm font-medium tabular-nums outline-none focus-visible:ring-2"
				title={summary}
				aria-label={summary}
			>
				<Icon icon="lucide:circle-alert" class="size-4" />
				{problems.length}
				<Icon icon="lucide:chevron-down" class="size-4" />
			</Popover.Trigger>
			<Popover.Content side="top" align="end" max_width={420} class="wrap-anywhere">
				<ul class="grid gap-2 text-sm" data-form-problem-list>
					{#each problems as { at, label, text } (at)}
						<li>{#if label}<span class="font-medium">{label}:</span>{' '}{/if}<span class="text-destructive">{text}</span></li>
					{/each}
				</ul>
			</Popover.Content>
		</Popover.Root>
	{/if}
	{#if refusal !== undefined}<p class="sr-only" role="alert">{refusal}</p>{/if}
</div>
