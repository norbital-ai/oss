<script lang="ts" module>
	import { getContext, setContext, type Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	const FIELD_PRESENTATION = Symbol.for('norbital.ui.field.presentation');
	/** The enclosing field owns the error hint for this control, including structured editors. */
	export const useFieldPresentation = () =>
		getContext<{ readonly id: string } | undefined>(FIELD_PRESENTATION);
</script>

<script lang="ts">
	import { create_field } from '../behaviors/index.js';
	import DescriptionHint from './description-hint.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { useSectionHeading } from './section.svelte';
	import { cn, ui_text } from '../primitives/utils.js';

	let {
		id,
		label,
		help,
		error,
		readonly = false,
		required = false,
		dirty = false,
		dense = false,
		wide = false,
		tracking,
		reattach,
		class: className,
		children,
		...rest
	}: Omit<HTMLAttributes<HTMLDivElement>, 'id' | 'children'> & {
		/** The control's element id, which the label names. */
		id: string;
		/** The field's label. */
		label: string;
		/** A hint beside the label, shown when there is no error. */
		help?: string;
		/** The field's error, shown in place of `help`. */
		error?: string;
		/** A value shown, not edited: no required or dirty mark, the label names a group. */
		readonly?: boolean;
		/** Marks the label as required. */
		required?: boolean;
		/** The draft differs from what the form opened with (the row, else the defaults). */
		dirty?: boolean;
		/** A compact row (a grid's or inspector's): tighter spacing and no hint. */
		dense?: boolean;
		/** A multi-line/block field spanning the full grid width. */
		wide?: boolean;
		/** Present while this field is live-tracking a derived watcher rule. */
		tracking?: { readonly tooltip?: string };
		/** Present after a manual override when re-syncing to the derived value is available. */
		reattach?: { readonly tooltip: string; readonly run: () => void };
		/** The control. */
		children: Snippet;
	} = $props();
	const t = ui_text();
	const description = $derived(error ?? help);
	const parentPresentation = useFieldPresentation();
	const sectionHeading = parentPresentation === undefined ? useSectionHeading() : undefined;
	$effect(() => {
		if (sectionHeading === undefined) return;
		return sectionHeading.register(id);
	});
	// A sole field directly under a titled section does not repeat the section's title as a second visible label.
	const redundantLabel = $derived(
		label.trim() === '' ||
			(sectionHeading !== undefined &&
				sectionHeading.sole &&
				sectionHeading.title !== undefined &&
				label.trim().toLowerCase() === sectionHeading.title.trim().toLowerCase())
	);
	const showDirty = $derived(!readonly && dirty);
	const showTracking = $derived(!readonly && !dense && tracking !== undefined);
	const showReattach = $derived(!readonly && !dense && reattach !== undefined);
	const showHint = $derived(Boolean(description) && !dense);
	const showHeader = $derived(
		(!dense && !redundantLabel) || showDirty || showTracking || showReattach || showHint
	);
	// svelte-ignore state_referenced_locally -- field id is stable for the control lifetime
	const field = create_field({
		id,
		has_description: () => Boolean(help) && !dense,
		error: () => error,
		required: () => required,
		readonly: () => readonly
	});
	setContext(FIELD_PRESENTATION, {
		get id() {
			return id;
		}
	});
</script>

<div
	{...rest}
	class={cn(
		'grid min-w-0 content-start',
		wide && 'col-span-full',
		dense ? 'relative gap-0 py-0.5' : 'gap-0 md:gap-1.5',
		className
	)}
	data-field-control
	data-field-large={wide || undefined}
	data-readonly={readonly || undefined}
	data-invalid={field.invalid ? true : undefined}
	data-dense-control={dense || undefined}
	data-field-dirty={dirty || undefined}
	data-field-tracking={showTracking || undefined}
	role={readonly ? 'group' : undefined}
	aria-labelledby={readonly ? `${id}-label` : undefined}
	{@attach (node) => {
		if (readonly) return;
		const control = node.querySelector(`#${CSS.escape(id)}`);
		const attrs = field.control_attrs();
		if (attrs['aria-required']) control?.setAttribute('aria-required', 'true');
		else control?.removeAttribute('aria-required');
		if (attrs['aria-describedby']) control?.setAttribute('aria-describedby', attrs['aria-describedby']);
		else control?.removeAttribute('aria-describedby');
		if (field.invalid) {
			control?.setAttribute('aria-invalid', 'true');
			control?.setAttribute('aria-errormessage', `${id}-error`);
		} else {
			control?.removeAttribute('aria-invalid');
			control?.removeAttribute('aria-errormessage');
		}
	}}
>
	{#if showHeader}
		<div class={cn('flex min-w-0 items-center gap-1', dense && 'pointer-events-none absolute end-0 top-1 z-10')}>
			<svelte:element
				this={readonly ? 'span' : 'label'}
				id={`${id}-label`}
				for={readonly ? undefined : id}
				class={cn(
					'min-w-0 break-words',
					dense || redundantLabel ? 'sr-only' : ['text-label', error && 'text-destructive']
				)}
			>
				{label}{#if !readonly && required}<span class="text-destructive" aria-label={t('required')}
						>*</span
					>{/if}
			</svelte:element>
			{#if showDirty}<span
					class="size-1.5 shrink-0 rounded-full bg-warning"
					title={t('unsaved')}
					aria-label={t('unsaved')}
					data-field-dirty-mark
				></span>{/if}
			{#if showTracking}<span
					class="bg-brand/10 text-brand-text border-brand/25 inline-flex items-center gap-1 rounded-full border px-1.5 py-px text-micro font-medium select-none"
					title={tracking?.tooltip ?? t('autoTracked')}
					data-field-tracking-badge
				><Glyph name="link" class="size-2.5 shrink-0" /><span>{t('autoTracked')}</span></span>{/if}
			{#if showReattach && reattach}<button
					type="button"
					class="text-muted-foreground hover:text-foreground inline-flex size-5 shrink-0 items-center justify-center rounded-sm transition-colors"
					title={reattach.tooltip}
					aria-label={reattach.tooltip}
					data-field-reattach
					onclick={() => reattach.run()}
				><Glyph name="rotateCcw" class="size-3" /></button>{/if}
			{#if showHint && description}<DescriptionHint
					text={description}
					class={error ? 'text-destructive' : undefined}
				/>{/if}
		</div>
	{:else}
		<svelte:element
			this={readonly ? 'span' : 'label'}
			id={`${id}-label`}
			for={readonly ? undefined : id}
			class="sr-only"
		>
			{label}
		</svelte:element>
	{/if}
	{#if dense}
		<div class="flex min-h-8 min-w-0 items-center [&>*]:min-w-0 [&>*:not([role=checkbox]):not([role=switch])]:flex-1">
			{@render children()}
		</div>
	{:else if !wide}
		<div
			data-field-body
			class={cn(
				'flex min-h-8 min-w-0 items-center [&>*]:min-w-0 [&>*:not([role=checkbox]):not([role=switch])]:flex-1',
				showTracking && 'border-s-2 border-s-brand/50 ps-2'
			)}
		>
			{@render children()}
		</div>
	{:else}
		{@render children()}
	{/if}
	{#if help && !dense}<p {...field.description_attrs()} class="sr-only">{help}</p>{/if}
	{#if error}<p id={`${id}-error`} class="sr-only" role="alert">{error}</p>{/if}
</div>
