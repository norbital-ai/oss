<!--
@component
A text input (every `<input>` type), bindable `value`. `type="file"` binds `files` (or `on_files`) instead: a file
input's value is not writable. `readonly` (or an enclosing readonly form) shows the value as
copyable text, no field chrome; `disabled` (or an enclosing disabled form) keeps the box, muted.
-->
<script lang="ts">
	import { register_control } from '../../behaviors/index.js';
	import { CONTROL_SIZE } from '../../kinds/classes.js';
	import { cn, use_controls, ui_text, type WithElementRef } from '../utils.js';
	import type { HTMLInputAttributes, HTMLInputTypeAttribute } from 'svelte/elements';

	type InputType = Exclude<HTMLInputTypeAttribute, 'file'>;

	type Props = WithElementRef<
		Omit<HTMLInputAttributes, 'type'> &
			(
				| {
						/** The input type; `file` binds `files` instead of `value`. */
						type: 'file';
						/** The chosen files of a `type="file"` input; bindable. */
						files?: FileList;
						/** Called with the chosen files of a `type="file"` input on each change. */
						on_files?: (files: FileList | null) => void;
				  }
				| {
						/** The input type; default `text`. A readonly `password` or non-text type keeps its control, never shown as text. */
						type?: InputType;
						files?: undefined;
						on_files?: undefined;
				  }
			)
	>;

	let {
		ref = $bindable(null),
		value = $bindable(),
		type,
		files = $bindable(),
		on_files,
		class: className,
		'data-slot': dataSlot = 'input',
		readonly,
		disabled,
		...restProps
	}: Props = $props();
	const controls = use_controls();
	const t = ui_text();
	// a secret or a non-text control never turns into visible text
	const asText = $derived(
		(readonly ?? controls.readonly) &&
			!['file', 'password', 'hidden', 'checkbox', 'radio', 'range', 'color'].includes(
				type ?? 'text'
			)
	);
	const off = $derived(disabled ?? controls.disabled);
	const isReadonly = $derived(Boolean(readonly ?? controls.readonly));
	const controlId = $derived(
		restProps.id ?? restProps.name ?? restProps['aria-label'] ?? undefined
	);

	$effect(() => {
		if (type === 'file' || type === 'hidden' || isReadonly || off || controlId === undefined) return;
		const secret = type === 'password';
		const ariaLabel = restProps['aria-label'];
		return register_control({
			id: `input:${controlId}`,
			kind: 'input',
			...(typeof ariaLabel === 'string' ? { label: ariaLabel } : {}),
			element: () => ref,
			disabled: () => Boolean(off || isReadonly),
			secret,
			state: () => ({ value: value ?? '', type: type ?? 'text' }),
			actions: {
				set: (next) => {
					if (typeof next === 'string' || typeof next === 'number') {
						value = String(next);
						if (ref instanceof HTMLInputElement) {
							ref.value = String(next);
							ref.dispatchEvent(new Event('input', { bubbles: true }));
							ref.dispatchEvent(new Event('change', { bubbles: true }));
						}
					}
				},
				clear: () => {
					value = '';
					if (ref instanceof HTMLInputElement) {
						ref.value = '';
						ref.dispatchEvent(new Event('input', { bubbles: true }));
						ref.dispatchEvent(new Event('change', { bubbles: true }));
					}
				}
			}
		});
	});

	// Special classes to hide spinners on number inputs for a cleaner look
	const numberInputClasses =
		'[&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none [-moz-appearance:textfield]';
</script>

{#snippet readonlyValue()}
	{#if value === undefined || value === null || value === ''}<span class="text-muted-foreground"
			>{t('none')}</span
		>{:else}{String(value)}{/if}
{/snippet}

{#if asText}
	{#await import('../copy-text/copy-text.svelte')}
		<span
			id={restProps.id ?? undefined}
			data-readonly
			class={cn(
				'inline-flex max-w-full min-w-0 items-start text-sm text-foreground tabular-nums',
				className
			)}
			><span class="line-clamp-3 min-w-0 break-words whitespace-pre-wrap select-text"
				>{@render readonlyValue()}</span
			></span
		>
	{:then { default: CopyText }}
		<CopyText
			id={restProps.id ?? undefined}
			text={value === undefined || value === null || value === '' ? '' : String(value)}
			class={cn('tabular-nums', className)}
			clamp
		>
			{@render readonlyValue()}
		</CopyText>
	{/await}
{:else if type === 'file'}
	<input
		bind:this={ref}
		data-slot={dataSlot}
		class={cn(
			CONTROL_SIZE,
			'block w-full rounded-control border border-border-control bg-surface-input pt-1.5 font-medium shadow-xs transition-[color,box-shadow] outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
			'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset',
			'aria-invalid:border-destructive aria-invalid:ring-ring-destructive aria-invalid:ring-inset',
			'disabled:bg-muted disabled:shadow-none',
			className
		)}
		type="file"
		bind:files
		{readonly}
		disabled={off}
		{...restProps}
		onchange={(e) => (on_files?.(e.currentTarget.files), restProps.onchange?.(e))}
	/>
{:else}
	<input
		bind:this={ref}
		data-slot={dataSlot}
		class={cn(
			CONTROL_SIZE,
			'block w-full rounded-control border border-border-control bg-surface-input py-1 shadow-xs transition-[color,box-shadow] outline-none selection:bg-primary selection:text-primary-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
			'focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset',
			'aria-invalid:border-destructive aria-invalid:ring-ring-destructive aria-invalid:ring-inset',
			'disabled:bg-muted disabled:shadow-none',
			type === 'number' && numberInputClasses,
			className
		)}
		{type}
		bind:value
		{readonly}
		disabled={off}
		{...restProps}
	/>
{/if}
