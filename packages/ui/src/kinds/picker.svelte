<!--
@component
Picks one row of a model by searching it through the viewer's own read grant; the value is the row's id.

@example
```svelte
<Picker {ctx} of="employee" where={{ active: { eq: true } }} value={id} on_change={(next) => (id = next)} />
```
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Json, Value } from './kind.js';
	import type { ModelKey, FieldOf, IdOf, OrderByOf, WhereOf } from '../model/types.js';
	import type { ReadError } from '../client/contract.js';

	/**
	 * Edits a relation or an `id` input: searches the target model through the caller's own read grant, so
	 * it lists only rows (and fields) the viewer may read. `label` defaults to the target model's `label`; a target
	 * without `search` is searched over its label's text and patterned `seq` fields. Each keystroke is a server search,
	 * so `limit` is the page shown, never the rows searched; rows sort by `order_by`, else by the label.
	 */
	export type PickerProps<C = ModelKey> = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The target model's handle. */
		of: C;
		/** The chosen id; any text is shown as not found, never trusted. */
		value: string | null;
		/** Called with the picked id, or `null` when cleared. */
		on_change(next: IdOf<C> | null): void;
		/** Fields that label each row; defaults to the target model's `label`. */
		label?: readonly FieldOf<C>[];
		/** Narrows the choices (a versioned catalogue's version in force, say): the caller decides, the picker only reads. */
		where?: WhereOf<C> & Json;
		/** Row order; defaults to the label. */
		order_by?: OrderByOf<C> & Json;
		/** `'approved'` offers the rows without what still waits for approval; the chosen row is shown either way. */
		as_of?: 'approved';
		/** Rows shown per search (default 20); never caps what is searched. */
		limit?: number;
		/** The id on the control, for `<label for>`; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Shows the chosen row's label, linked when available; an enclosing readonly form sets it. */
		readonly?: boolean;
		/** Muted and inert; defaults to the enclosing `Form`/`Field` mode. */
		disabled?: boolean;
		/** Marks the control invalid. */
		invalid?: boolean;
	};
</script>

<script lang="ts" generics="const C extends ModelKey">
	import Combobox from '../primitives/combobox/combobox.svelte';
	import { SELECT_VALUE, CONTROL_ICON } from './classes.js';
	import Icon from '../primitives/icon/icon-wrapper.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import Input from '../primitives/input/input.svelte';
	import { label as title } from '@norbital-ai/store/label';
	import { claimFieldControl, cn, ui_text, use_controls } from '../primitives/utils.js';
	import { Effect, Schedule } from 'effect';
	import { fork, observe_once as queryState } from '../effect/index.js';
	import { is_id } from '../form/form-state.svelte.js';
	import { currencyOf, format, picker_read } from './kind.js';
	import { by_id } from '../read/request.js';
	import { label_read } from '../relations/select.js';
	import { label as fieldLabel } from '../text/messages.js';
	import { optional_fuselage_of, withQueries } from '../client/context.js';
	import { open_record } from '../record/navigation.js';

	let {
		ctx,
		of,
		value,
		on_change,
		label,
		where,
		order_by,
		as_of,
		limit = 20,
		id = claimFieldControl(),
		readonly,
		disabled,
		invalid = false
	}: PickerProps<C> = $props();
	const controls = use_controls();
	const locked = $derived(readonly ?? controls.readonly);
	const fuselage = $derived(optional_fuselage_of(ctx));
	const host = $derived(ctx.ui.kinds);
	const target = $derived(host.catalog?.[of]);
	const labels = $derived(label ?? target?.label ?? []);
	const searchFields = $derived.by((): readonly string[] => {
		if (!target) return [];
		if ((target.search?.length ?? 0) > 0) {
			return (target.search ?? []).filter((f) => target.fields[f] !== undefined);
		}
		return labels.filter((f) => {
			const k = target.fields[f];
			return k !== undefined && (k.kind === 'text' || k.kind === 'seq');
		});
	});
	const shownLabelFields = $derived(new Set(label === undefined ? (target?.label ?? []) : labels));
	const extraSearchFields = $derived(searchFields.filter((f) => !shownLabelFields.has(f)));
	const readFields = $derived([...new Set([...labels, ...extraSearchFields])]);
	const searchPlaceholder = $derived.by((): string | undefined => {
		if (searchFields.length === 0) return undefined;
		const names = searchFields.map((f) =>
			fuselage !== undefined ? fieldLabel(fuselage, of, f) : f
		);
		return t('searchBy').replace('{fields}', names.join(t('listSeparator')));
	});
	type Hit = { id: string; text: string; codes: readonly string[]; found?: boolean };
	const PREFERRED_CODES = new Set(['source_number', 'code', 'number', 'sku', 'reference']);
	const codesOf = (
		row: { readonly [f: string]: Value },
		text: string,
		q: string
	): readonly string[] => {
		if (extraSearchFields.length === 0) return [];
		const needle = q.trim().toLowerCase();
		const entries: { readonly field: string; readonly text: string }[] = [];
		const seen = new Set<string>([text.trim().toLowerCase()]);
		for (const f of extraSearchFields) {
			const v = row[f];
			if (typeof v !== 'string' && typeof v !== 'number') continue;
			const s = String(v).trim();
			if (s === '' || seen.has(s.toLowerCase())) continue;
			seen.add(s.toLowerCase());
			entries.push({ field: f, text: s });
		}
		if (entries.length === 0) return [];
		const sorted = [...entries].sort((a, b) => {
			const aMatch = needle !== '' && a.text.toLowerCase().includes(needle) ? 0 : 1;
			const bMatch = needle !== '' && b.text.toLowerCase().includes(needle) ? 0 : 1;
			if (aMatch !== bMatch) return aMatch - bMatch;
			const aPref = PREFERRED_CODES.has(a.field) ? 0 : 1;
			const bPref = PREFERRED_CODES.has(b.field) ? 0 : 1;
			return aPref - bPref;
		});
		if (needle !== '') {
			const matched = sorted.filter((e) => e.text.toLowerCase().includes(needle));
			if (matched.length > 0) return matched.slice(0, 2).map((e) => e.text);
		}
		const first = sorted[0];
		return first === undefined ? [] : [first.text];
	};
	const t = ui_text();
	// The shared record identifier: declared label, otherwise its stable id.
	const textOf = (row: { readonly [f: string]: Value }) =>
		title(row, label === undefined ? (target?.record_label ?? []) : labels, (f, v) => {
			const kind = target?.fields[f];
			return kind === undefined
				? String(v)
				: format(kind, v, {
						locale: host.locale,
						zone: host.zone,
						currency: kind.kind === 'money' ? currencyOf(kind, row, host.currency) : undefined
					});
		}) ?? t('none');

	let query = $state('');
	const options = queryState<Hit[], ReadError>(() => {
		const read = host.query;
		if (read === undefined || locked) return null;
		const q = query;
		const filter: Json | undefined = where ?? undefined;
		return Effect.gen(function* () {
			yield* Effect.sleep(q === '' ? 0 : 250);
			return yield* read(
				withQueries(
					target?.record_label !== undefined
						? label_read(
								host.catalog,
								of,
								picker_read(target, readFields, { where: filter, order_by, limit, as_of }, q)
							)
						: {
								[of]: picker_read(target, readFields, { where: filter, order_by, limit, as_of }, q)
							},
					host.catalog
				)
			);
		}).pipe(
			Effect.map((answer) =>
				(answer[of]?.rows ?? []).map((row) => {
					const text = textOf(row);
					return { id: row.id, text, codes: codesOf(row, text, q), found: true };
				})
			)
		);
	});
	const TRANSIENT_CODES = new Set(['transport', 'busy', 'internal']);
	const transientRead = (error: ReadError): boolean =>
		error._tag === 'TransportFailed' ||
		(error._tag === 'ReadFailed' && TRANSIENT_CODES.has(error.code));

	const selected = queryState<Hit | null, ReadError>(() => {
		const read = host.query,
			id = value;
		if (read === undefined || id === null) return null;
		return read(
			withQueries(
				target?.record_label !== undefined
					? label_read(host.catalog, of, { where: { id: { eq: id } }, limit: 1 })
					: by_id(of, id, labels),
				host.catalog
			)
		).pipe(
			Effect.retry({ while: transientRead, times: 2, schedule: Schedule.spaced('80 millis') }),
			Effect.map((answer): Hit => {
				const row = answer[of]?.rows[0];
				const text = row === undefined ? t('not_found') : textOf(row);
				return {
					id,
					text,
					codes: row === undefined ? [] : codesOf(row, text, ''),
					found: row !== undefined
				};
			})
		);
	});
	const hits = $derived(options.current ?? []);
	const hitById = $derived(new Map(hits.map((h) => [h.id, h])));
	const hasBadges = $derived(hits.some((h) => h.codes.length > 0));
	const status = $derived<'idle' | 'loading' | 'failed'>(
		options.loading ? 'loading' : options.error !== undefined ? 'failed' : 'idle'
	);
	let chosen = $state<Hit | null>(null);
	const current = $derived(
		chosen?.id === value
			? chosen
			: selected.current?.id === value
				? selected.current
				: selected.error === undefined || value === null
					? null
					: // a failed read is no answer: it never claims the row is gone or hidden
						{ id: value, text: t('recordUnavailable'), codes: [], found: false }
	);
	const type = (q: string) => {
		query = q;
	};
	const choose = (next: string | null) => {
		chosen = hits.find((hit) => hit.id === next) ?? null;
		on_change(is_id<C>(next) ? next : null);
	};
	const refGlyph = $derived(of === 'sys_user' ? ('user' as const) : ('link' as const));
	const readonlyText = $derived(
		value === null ? '' : (current?.text ?? (host.query === undefined ? value : ''))
	);
	const isLinked = $derived(
		value !== null &&
			of !== '' &&
			readonlyText !== '' &&
			current?.found !== false &&
			fuselage !== undefined
	);
</script>

<!-- A read-only relation opens its target when available. It never offers a second copy action. -->
{#snippet selection()}
	{#if of === 'sys_team'}
		<Icon name="lucide:users" class={CONTROL_ICON} />
	{:else}
		<Glyph name={refGlyph} class={CONTROL_ICON} />
	{/if}
	<span class="truncate" title={readonlyText}>{readonlyText}</span>
{/snippet}
{#if locked}
	{#if isLinked && value !== null}
		<button
			{id}
			type="button"
			class={cn(
				SELECT_VALUE,
				'cursor-pointer select-none hover:text-brand-text hover:underline focus-visible:text-brand-text underline-offset-2'
			)}
			data-selector-value
			data-ref="one"
			data-ref-open={value}
			title={readonlyText}
			onclick={(e) => {
				e.stopPropagation();
				open_record(of, value);
			}}
		>
			{@render selection()}
		</button>
	{:else}
		<span
			{id}
			class={SELECT_VALUE}
			data-selector-value
			data-ref={readonlyText && current?.found !== false ? 'one' : undefined}
		>
			{#if value !== null && current?.found === false && selected.error !== undefined}
				<button
					type="button"
					class="inline-flex min-w-0 cursor-pointer items-center gap-1 truncate text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
					data-picker-retry
					onclick={(e) => {
						e.stopPropagation();
						fork(selected.refetch());
					}}
				>
					<span class="truncate">{current.text}</span>
				</button>
			{:else if value === null || current?.found === false}
				<span class="truncate text-muted-foreground">{current?.text || t('none')}</span>
			{:else if readonlyText}
				{@render selection()}
			{/if}
		</span>
	{/if}
{:else if host.query === undefined}
	<!-- no client above: an id is typed -->
	<Input
		{id}
		value={value ?? ''}
		oninput={(e) => choose(e.currentTarget.value.trim() || null)}
		{readonly}
		{disabled}
		aria-invalid={invalid ? 'true' : undefined}
	/>
{:else}
	<!-- the list floats in a portal: a picker in a clipped header or a scroller still opens over the page -->
	{#snippet optionLead(option: { readonly value: string })}
		{@const codes = hitById.get(option.value)?.codes ?? []}
		{#if codes.length > 0}
			<span
				class="inline-flex max-w-[45%] shrink-0 items-center gap-1.5 overflow-hidden"
				data-picker-codes
			>
				{#each codes as code (code)}
					<span
						class="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-micro tabular-nums text-muted-foreground"
					>
						{code}
					</span>
				{/each}
				<span class="shrink-0 text-border select-none" aria-hidden="true">|</span>
			</span>
		{/if}
	{/snippet}
	<Combobox
		{id}
		{readonly}
		{disabled}
		{invalid}
		{status}
		clearable
		search_placeholder={searchPlaceholder}
		lead={hasBadges ? optionLead : undefined}
		options={hits.map((h) => ({
			value: h.id,
			label: h.text,
			title: h.codes.length > 0 ? `${h.codes.join(' / ')} | ${h.text}` : h.text
		}))}
		{value}
		display={current?.text}
		on_search={type}
		on_change={choose}
	/>
{/if}
