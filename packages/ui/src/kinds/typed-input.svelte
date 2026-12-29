<script lang="ts">
	import { PROBLEM } from './classes.js';
	// A kind typed as text (int, number, decimal, text): the value changes only when the text parses, so a
	// half-typed "1." never reaches the draft as a wrong number, and a parse problem shows under the box.
	import { KINDS } from './registry.js';
	import { watch } from '../behaviors/index.js';
	import Input from '../primitives/input/input.svelte';
	import { ui_text } from '../primitives/utils.js';
	import { format, parse, type Value, type Kind } from './kind.js';

	let {
		kind,
		value,
		on_change,
		id,
		disabled = false,
		invalid = false,
		placeholder
	}: {
		kind: Kind;
		value: Value;
		on_change(next: Value): void;
		id?: string;
		disabled?: boolean;
		invalid?: boolean;
		placeholder?: string;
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
	function input(next: string) {
		text = next;
		const p = parse(kind, next, t);
		problem = 'error' in p ? p.error : null;
		if ('value' in p) {
			last = p.value;
			on_change(p.value);
		}
	}
	/** A parsed number leaves the box in its canonical spelling ('.56' becomes '0.56') once typing pauses. */
	function settle() {
		if (problem === null && last !== undefined) text = shown(last);
	}
</script>

<div class="relative w-full min-w-0">
	<Input
		{id}
		value={text}
		oninput={(e) => input(e.currentTarget.value)}
		onblur={settle}
		inputmode={kind.kind === 'int' ? 'numeric' : numeric ? 'decimal' : undefined}
		type={kind.kind === 'text' && kind.format === 'email'
			? 'email'
			: kind.kind === 'text' && kind.format === 'url'
				? 'url'
				: kind.kind === 'text' && kind.format === 'phone'
					? 'tel'
					: 'text'}
		maxlength={kind.kind === 'text' ? kind.max : undefined}
		class={numeric ? 'tabular-nums' : undefined}
		aria-invalid={invalid || problem !== null ? 'true' : undefined}
		{disabled}
		{placeholder}
		title={problem}
	/>
	{#if problem}<p class={PROBLEM} role="alert">{problem}</p>{/if}
</div>
