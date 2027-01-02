<!--
@component
An exact money amount in `currency`: the currency as the box's leading affix, the amount typed plain and shown grouped in
the currency's minor digits once the box loses focus. Kept as its exact decimal text.

@example
```svelte
<MoneyInput {ctx} currency="SGD" value={amount} on_change={(next) => (amount = next)} />
```
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Value } from './kind.js';

	/** An exact amount in `currency`, typed to at most its minor digits (or `scale`). */
	export type MoneyInputProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The amount as a Decimal; `null` when empty. */
		value: Value;
		/** Called with a Decimal once the text is a whole number (`null` when cleared); half-typed text like `1.` is held back. */
		on_change(next: Value): void;
		/** ISO 4217 code shown as the leading affix; sets the minor digits. Omitted, digits are unbounded. */
		currency?: string;
		/** Decimal places allowed, overriding the currency's minor digits. */
		scale?: number;
		/** The id on the input, for `<label for>`; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Shows the formatted amount as copyable text; defaults to the enclosing `Form`/`Field` mode. */
		readonly?: boolean;
		/** Muted and inert; defaults to the enclosing `Form`/`Field` mode. */
		disabled?: boolean;
		/** Marks the box invalid (a value problem marks it too). */
		invalid?: boolean;
		/** Lowest allowed amount; when >= 0, hides the touch sign toggle and disallows negative signs. */
		min?: number;
	};
</script>

<script lang="ts">
	import { watch } from '../behaviors/index.js';
	import { COUNTRY_CODES, flagOf } from '../primitives/country-picker/countries.js';
	import {
		claimFieldControl,
		cn,
		coarsePointer,
		ui_text,
		use_controls
	} from '../primitives/utils.js';
	import { CONTROL, PROBLEM } from './classes.js';
	import CopyText from '../primitives/copy-text/copy-text.svelte';
	import { format, minorDigits, moneyProblem, normalizeDecimalInput } from './kind.js';

	let {
		ctx,
		value,
		on_change,
		currency,
		scale,
		id = claimFieldControl(),
		readonly,
		disabled,
		invalid = false,
		min
	}: MoneyInputProps = $props();
	const controls = use_controls();
	const host = $derived(ctx.ui.kinds);
	const off = $derived(disabled ?? controls.disabled);
	const allowNegative = $derived(min === undefined || min < 0);
	const minor = $derived(currency === undefined ? undefined : minorDigits(currency));
	const digits = $derived(scale ?? minor);
	const t = ui_text();
	const problem = $derived(value === null ? null : moneyProblem(String(value), currency, scale, t));
	// ISO 4217 codes lead with their country's (EUR's is the EU's)
	const flag = $derived(
		currency !== undefined &&
			(COUNTRY_CODES.includes(currency.slice(0, 2)) || currency.startsWith('EU'))
			? flagOf(currency.slice(0, 2))
			: ''
	);

	let text = $state(''),
		focused = $state(false);
	let last: Value | undefined;
	watch.pre(
		() => value,
		(value) => {
			// an outside change (reset, refusal, a transform's echo) replaces the text; our own echo does not
			if (value !== last) {
				text =
					value === null
						? ''
						: String(value)
								.replace(/(\.\d*?)0+$/, '$1')
								.replace(/\.$/, '');
				last = value;
			}
		}
	);
	// grouped in the viewer's locale and padded to the minor digits, except while typed
	const shown = $derived(
		focused || text === '' || !/^-?\d+(\.\d+)?$/.test(text)
			? text
			: format({ kind: 'decimal', scale: digits ?? 0 }, text, { locale: host.locale })
	);

	function input(raw: string) {
		// normalize locale decimal commas before stripping grouping separators, then keep digits, one leading minus, one point
		const filtered = raw.replace(
			allowNegative ? /[^\d.,\s_\u00A0\u202F'-]/g : /[^\d.,\s_\u00A0\u202F']/g,
			''
		);
		const normalized = normalizeDecimalInput(filtered, host.locale);
		const clean = normalized
			.replace(allowNegative ? /[^\d.-]/g : /[^\d.]/g, '')
			.replace(/(?!^)-/g, '')
			.replace(/(\..*)\./g, '$1');
		const [whole, fraction] = clean.split('.');
		text =
			fraction === undefined || digits === undefined
				? clean
				: digits === 0
					? (whole ?? '')
					: `${whole}.${fraction.slice(0, digits)}`;
		// a half-typed "1." or "-" never reaches the draft as a wrong amount
		const next = /^-?\d+(\.\d+)?$/.test(text) ? text : text === '' ? null : undefined;
		if (next !== undefined) {
			last = next;
			on_change(next);
		}
	}

	function toggleSign() {
		if (off || !allowNegative) return;
		input(text.startsWith('-') ? text.slice(1) : `-${text}`);
	}
</script>

{#if readonly ?? controls.readonly}
	{@const read =
		currency === undefined && value !== null
			? shown
			: format({ kind: 'money' }, value, { locale: host.locale, currency })}
	<CopyText
		{id}
		text={read}
		class="items-center text-xs font-normal tabular-nums align-middle pointer-coarse:text-[0.8125rem]/[normal]"
	/>
{:else}
	<div
		data-money-input
		class={cn(
			CONTROL,
			'relative flex items-center gap-0 px-0 font-normal focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 focus-within:ring-inset',
			off && 'cursor-not-allowed bg-muted opacity-50',
			(invalid || problem !== null) && 'border-destructive'
		)}
	>
		{#if currency}
			<span
				class="flex h-full shrink-0 items-center gap-1 border-r border-input px-2.5 text-xs font-medium text-muted-foreground tabular-nums"
			>
				{#if flag}<span aria-hidden="true">{flag}</span>{/if}{currency}
			</span>
		{/if}
		<input
			{id}
			type="text"
			inputmode="decimal"
			enterkeyhint="next"
			autocomplete="off"
			spellcheck={false}
			class="h-full min-w-0 flex-1 bg-transparent px-3 tabular-nums outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
			placeholder={minor === undefined || minor === 0 ? '0' : `0.${'0'.repeat(minor)}`}
			title={problem}
			value={shown}
			disabled={off}
			aria-invalid={invalid || problem !== null ? 'true' : undefined}
			onfocus={(event) => {
				const input = event.currentTarget;
				const selected = input.selectionStart === 0 && input.selectionEnd === input.value.length;
				focused = true;
				// Resolve the display change before the browser selects the focused text.
				if (input.value !== text) {
					input.value = text;
					if (selected) input.select();
				}
			}}
			onblur={() => (focused = false)}
			oninput={(e) => input(e.currentTarget.value)}
		/>
		{#if allowNegative && coarsePointer.current}
			<button
				type="button"
				class={cn(
					'hit-expand hit-expand-end [--hit-target:0px] mr-1.5 inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent disabled:pointer-events-none disabled:opacity-50',
					text.startsWith('-') && 'bg-accent text-accent-foreground'
				)}
				aria-label="±"
				aria-pressed={text.startsWith('-')}
				disabled={off}
				data-sign-toggle
				onpointerdown={(e) => e.preventDefault()}
				onclick={toggleSign}
			>
				±
			</button>
		{/if}
		{#if problem}<p class={PROBLEM} role="alert">{problem}</p>{/if}
	</div>
{/if}
