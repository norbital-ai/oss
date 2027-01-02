<script lang="ts">
	import { PROBLEM } from './classes.js';
	// A kind typed as text (int, number, decimal, text): the value changes only when the text parses, so a
	// half-typed "1." never reaches the draft as a wrong number, and a parse problem shows under the box.
	import { KINDS } from './registry.js';
	import { watch } from '../behaviors/index.js';
	import Input from '../primitives/input/input.svelte';
	import { cn, coarsePointer, ui_text } from '../primitives/utils.js';
	import { parse, type Value, type Kind } from './kind.js';

	let {
		kind,
		value,
		on_change,
		id,
		disabled = false,
		invalid = false,
		placeholder,
		locale
	}: {
		kind: Kind;
		value: Value;
		on_change(next: Value): void;
		id?: string;
		disabled?: boolean;
		invalid?: boolean;
		placeholder?: string;
		/** Viewer locale used for decimal separator normalization. */
		locale?: string;
	} = $props();

	const t = ui_text();
	const shown = (v: Value) => (v === null ? '' : String(v));
	let text = $state('');
	let problem = $state<string | null>(null);
	let last: Value | undefined;
	watch.pre(
		() => value,
		(value) => {
			// an outside change (reset, refusal, another field's transform echo) replaces the text; our own echo does not
			if (value !== last) {
				text = shown(value);
				problem = null;
				last = value;
			}
		}
	);
	const numeric = $derived(KINDS[kind.kind].numeric);
	const min = $derived(
		kind.kind === 'int' || kind.kind === 'number' || kind.kind === 'decimal' ? kind.min : undefined
	);
	const allowNegative = $derived(numeric && (min === undefined || min < 0));
	const showSignToggle = $derived(allowNegative && coarsePointer.current);
	const isEmail = $derived(kind.kind === 'text' && kind.format === 'email');
	const isUrl = $derived(kind.kind === 'text' && kind.format === 'url');
	const isPhone = $derived(kind.kind === 'text' && kind.format === 'phone');

	function input(next: string) {
		text = next;
		const p = parse(kind, next, t, locale);
		problem = 'error' in p ? p.error : null;
		if ('value' in p) {
			last = p.value;
			on_change(p.value);
		}
	}
	function toggleSign() {
		if (disabled || !allowNegative) return;
		if (text.startsWith('-')) {
			input(text.slice(1));
		} else if (text === '') {
			text = '-';
			problem = null;
		} else {
			input(`-${text}`);
		}
	}
	/** A parsed number leaves the box in its canonical spelling ('.56' becomes '0.56') once typing pauses. */
	function settle() {
		if (text === '-') {
			const p = parse(kind, text, t, locale);
			problem = 'error' in p ? p.error : null;
			return;
		}
		if (problem === null && last !== undefined) text = shown(last);
	}
</script>

<div class="relative w-full min-w-0">
	<Input
		{id}
		value={text}
		oninput={(e) => input(e.currentTarget.value)}
		onblur={settle}
		inputmode={kind.kind === 'int'
			? 'numeric'
			: numeric
				? 'decimal'
				: isEmail
					? 'email'
					: isUrl
						? 'url'
						: isPhone
							? 'tel'
							: undefined}
		type={isEmail ? 'email' : isUrl ? 'url' : isPhone ? 'tel' : 'text'}
		autocapitalize={isEmail || isUrl ? 'none' : undefined}
		autocorrect={isEmail || isUrl ? 'off' : undefined}
		spellcheck={isEmail || isUrl || numeric ? false : undefined}
		autocomplete={isPhone ? 'tel' : numeric ? 'off' : undefined}
		enterkeyhint={isEmail || isUrl || isPhone || numeric ? 'next' : undefined}
		maxlength={kind.kind === 'text' ? kind.max : undefined}
		class={cn(numeric && 'tabular-nums', showSignToggle && 'pr-8')}
		aria-invalid={invalid || problem !== null ? 'true' : undefined}
		{disabled}
		{placeholder}
		title={problem}
	/>
	{#if showSignToggle}
		<button
			type="button"
			class={cn(
				'hit-expand hit-expand-end [--hit-target:0px] absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent disabled:pointer-events-none disabled:opacity-50',
				text.startsWith('-') && 'bg-accent text-accent-foreground'
			)}
			aria-label="±"
			aria-pressed={text.startsWith('-')}
			{disabled}
			data-sign-toggle
			onpointerdown={(e) => e.preventDefault()}
			onclick={toggleSign}
		>
			±
		</button>
	{/if}
	{#if problem}<p class={PROBLEM} role="alert">{problem}</p>{/if}
</div>
