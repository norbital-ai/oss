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
	import Tooltip from '../primitives/tooltip/tooltip.svelte';
	import { useSectionHeading } from './section.svelte';
	import { cn, provideFieldControl, ui_text } from '../primitives/utils.js';

	const uid = $props.id();
	let {
		id = uid,
		label,
		help,
		error,
		readonly = false,
		required = false,
		dirty = false,
		dense = false,
		wide = false,
		auto_track,
		was,
		class: className,
		children,
		...rest
	}: Omit<HTMLAttributes<HTMLDivElement>, 'id' | 'children'> & {
		/** The control's element id, which the label names. Left out, the first kit input inside takes one made here. */
		id?: string;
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
		/** Explicit opt-in/opt-out toggle for a derived (watcher) field, rendered as an icon next to the label. */
		auto_track?: {
			readonly tracking: boolean;
			readonly tooltip: string;
			readonly label: string;
			readonly toggle: () => void;
		};
		/** The value this one is about to replace: struck through beside the label, where it moves nothing. */
		was?: Snippet | undefined;
		/** The control. */
		children: Snippet;
	} = $props();
	const t = ui_text();
	// svelte-ignore state_referenced_locally -- a page that gives the id wires it to its control itself, as before
	if (id === uid) provideFieldControl(() => uid);
	const description = $derived(error ?? help);
	const parentPresentation = useFieldPresentation();
	const sectionHeading = parentPresentation === undefined ? useSectionHeading() : undefined;
	$effect(() => {
		if (sectionHeading === undefined) return;
		return sectionHeading.register(id, () => (titled ? marks : undefined));
	});
	// A sole field directly under a titled section does not repeat the section's title as a second visible label.
	// The section's heading is then its label, and shows its marks: a row of their own would push the field down.
	const titled = $derived(
		!dense &&
			sectionHeading !== undefined &&
			sectionHeading.sole &&
			sectionHeading.title !== undefined &&
			['', sectionHeading.title.trim().toLowerCase()].includes(label.trim().toLowerCase())
	);
	const redundantLabel = $derived(titled || label.trim() === '');
	const showDirty = $derived(!readonly && dirty);
	const showAutoTrack = $derived(!readonly && !dense && auto_track !== undefined);
	const showTracking = $derived(showAutoTrack && auto_track?.tracking === true);
	const showHint = $derived(Boolean(description) && !dense);
	const showHeader = $derived(
		!titled &&
			((!dense && (!redundantLabel || was !== undefined)) || showDirty || showAutoTrack || showHint)
	);
	/** An editor that labels its own fields: its unsaved mark takes no row, so the first change does not push it down. */
	const floating = $derived(dense || (label.trim() === '' && !showAutoTrack && !showHint));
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

{#snippet marks()}
	{#if showDirty}<span
			class="size-1.5 shrink-0 rounded-full bg-warning"
			title={t('unsaved')}
			aria-label={t('unsaved')}
			data-field-dirty-mark
		></span>{/if}
	{#if was && !dense}<del
			class="text-destructive min-w-0 truncate text-xs"
			aria-label={t('previousValue')}>{@render was()}</del
		>{/if}
	{#if showAutoTrack && auto_track}
		<Tooltip text={auto_track.tooltip} side="top" content_class="max-w-72 whitespace-pre-line">
			{#snippet trigger({ props })}
				{@const { onclick: onTipClick, ...tipProps } = props as {
					onclick?: (event: MouseEvent) => void;
				} & Record<string, unknown>}
				<button
					{...tipProps}
					type="button"
					class={cn(
						'hit-expand -my-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring',
						auto_track.tracking
							? 'bg-brand/10 text-brand-text border-brand/25 hover:bg-brand/20 border'
							: 'text-muted-foreground hover:bg-accent hover:text-foreground'
					)}
					aria-label={auto_track.label}
					aria-pressed={auto_track.tracking}
					data-field-tracking-toggle={auto_track.tracking ? 'on' : 'off'}
					onclick={(event) => {
						onTipClick?.(event);
						auto_track.toggle();
					}}
				>
					<Glyph name={auto_track.tracking ? 'link' : 'unlink'} class="size-3" />
				</button>
			{/snippet}
		</Tooltip>
	{/if}
	{#if showHint && description}
		<!-- as tall as the label's line; an error with no help before it takes no width either, so a long label never wraps for it -->
		<span
			class={cn(
				'-my-0.5 -ms-1 flex justify-end',
				help === undefined ? 'min-w-0 shrink-[99999]' : 'shrink-0'
			)}
		>
			<DescriptionHint text={description} class={cn('ms-1', error && 'text-destructive')} />
		</span>
	{/if}
{/snippet}

<div
	{...rest}
	class={cn(
		'grid min-w-0 content-start',
		wide && 'col-span-full',
		dense ? 'gap-0 py-0.5' : 'gap-0 md:gap-1.5',
		floating && 'relative',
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
		if (attrs['aria-describedby'])
			control?.setAttribute('aria-describedby', attrs['aria-describedby']);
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
		<div
			class={cn(
				'flex min-w-0 items-center gap-1',
				floating && 'pointer-events-none absolute end-0 top-1 z-10'
			)}
		>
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
			{@render marks()}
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
		{#if was}<del
				class="text-destructive block truncate text-tiny leading-3"
				aria-label={t('previousValue')}>{@render was()}</del
			>{/if}
		<div
			class="flex min-h-8 min-w-0 items-center [&>*]:min-w-0 [&>*:not([role=checkbox]):not([role=switch]):not([role=radiogroup][data-segmented-control]):not([data-field-dense-error])]:flex-1"
		>
			{@render children()}
			{#if error}
				<span class="ms-1 flex shrink-0 items-center" data-field-dense-error>
					<DescriptionHint text={error} class="hit-expand text-destructive" />
				</span>
			{/if}
		</div>
	{:else if !wide}
		<div
			data-field-body
			class="flex min-h-8 min-w-0 items-center [&>*]:min-w-0 [&>*:not([role=checkbox]):not([role=switch]):not([role=radiogroup][data-segmented-control])]:flex-1"
		>
			{@render children()}
		</div>
	{:else}
		{@render children()}
	{/if}
	{#if help && !dense}<p {...field.description_attrs()} class="sr-only">{help}</p>{/if}
	{#if error}<p id={`${id}-error`} class="sr-only" role="alert">{error}</p>{/if}
</div>
