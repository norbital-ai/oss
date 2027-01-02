<!--
@component
Shows any stored or input value by its kind; readonly form values stay copyable.

States render as a `StateBadge`, enums as badges in their catalogue words, a readonly currency as a badge, refs as the target's label, markdown
rendered, objects, lists and JSON as `StructuredData`, custom kinds through their field renderer; a missing value
(or an empty readonly list) shows "none".

@example
```svelte
<Show {ctx} kind={{ kind: 'money', currency: 'SGD' }} value={1250} />
```
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import { Array as Arr } from 'effect';
	import type { Value, Kind } from './kind.js';

	/** A value and its declared kind, with optional row/relation context for labels and currency; readonly output remains copyable. */
	export type ShowProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The declared kind that picks the renderer and formatting. */
		kind: Kind;
		/** The value to show; `undefined` and `null` show "none". */
		value: Value | undefined;
		/** The field name: scopes enum/state words and labels the value. */
		name?: string;
		/** The owning row, read for a money field's currency and a custom renderer's context. */
		row?: { readonly [field: string]: Value };
		/** Classes for the rendered value. */
		class?: string;
		/** Form-style read-only output: plain values become copyable, refs a read-only picker, CEL a read-only code view. */
		readonly?: boolean;
		/** Compact table/card cell presentation: unbordered enums, quiet false/empty dashes. */
		dense?: boolean;
		/** Relation targets; with `readonly`, the value shows as a label of the first target model. */
		relation?: { targets: readonly string[] };
		/** The row field holding an address, handed to a custom renderer. */
		address?: string;
		/** The id on the rendered element, for label association. */
		id?: string;
		/** The value this one replaced, shown struck through beside it (inside it, in a structure), in its own row's context. */
		was?: Former | undefined;
	};
	/** A value as it was, with the row it was in (its currency). */
	export type Former = { readonly value: Value; readonly row: { readonly [field: string]: Value } };
</script>

<script lang="ts">
	import { Schema } from 'effect';
	import { input_schema } from '@norbital-ai/store/kind';
	import { use_enum_text } from '../model/context.js';
	import Badge from '../primitives/badge/badge.svelte';
	import CopyText from '../primitives/copy-text/copy-text.svelte';
	import ReadonlyMarkdown from '../editors/readonly-markdown.svelte';
	import CodeEditor from '../editors/code-editor.svelte';
	import Icon from '../primitives/icon/iconify.svelte';
	import { cn, ui_text } from '../primitives/utils.js';
	import { field_entry } from './builtin/index.js';
	import { renderer_of } from './context.js';
	import { arcOf, currencyOf, format, shownKind, tone, value_object } from './kind.js';
	import { KINDS } from './registry.js';
	import { code_height } from './classes.js';
	import Self from './show.svelte';
	import Changed from './changed.svelte';
	import StateBadge from './state-badge.svelte';
	import StructuredData from './structured-data.svelte';
	import { is_json_schema_document } from './json-schema.js';
	import Picker from './picker.svelte';

	let {
		ctx,
		kind: declared,
		value,
		name = '',
		row = {},
		class: className,
		readonly = false,
		dense = false,
		relation,
		address,
		id,
		was
	}: ShowProps = $props();
	const ENUM_DOT = {
		neutral: 'bg-muted-foreground/60',
		info: 'bg-info',
		success: 'bg-success',
		warning: 'bg-warning',
		danger: 'bg-destructive'
	} as const;
	const host = $derived(ctx.ui.kinds);
	const t = ui_text();
	const words = use_enum_text(() => ctx);
	const kind = $derived(shownKind(declared));
	const field = $derived(field_entry(kind, host));
	// blank text is no value: every empty field reads the same "—", unless a custom renderer shows it
	const held = (value: Value | undefined): Value =>
		typeof value === 'string' && value.trim() === '' && !field?.entry.renderer
			? null
			: (value ?? null);
	const v = $derived(held(value));
	const text = $derived(
		format(kind, value, {
			locale: host.locale,
			zone: host.zone,
			currency: kind.kind === 'money' ? currencyOf(kind, row, host.currency) : undefined
		})
	);
	const shape = $derived(
		kind.kind === 'custom' && field?.entry.renderer === undefined
			? field?.entry.shape
			: kind.kind === 'json'
				? kind.shape
				: kind.kind === 'union' && 'of' in kind
					? kind.of.find((arm) => Schema.is(input_schema(arm))(value))
					: undefined
	);
	const object = $derived(value_object(v) ? v : null);
	/** A structure tells its own change, field by field. */
	const structured = $derived(
		field?.entry.renderer === undefined &&
			relation === undefined &&
			kind.kind !== 'ref' &&
			kind.kind !== 'enum' &&
			(kind.many === true || ['json', 'custom', 'object', 'record', 'union'].includes(kind.kind))
	);
	const numeric = $derived(KINDS[kind.kind].numeric);
</script>

{#snippet inline()}
	{#if kind.kind === 'text' && kind.format === 'email'}
		<a
			class={cn('min-w-0 break-words underline-offset-2 hover:underline', className)}
			href={`mailto:${text}`}>{text}</a
		>
	{:else if kind.kind === 'text' && kind.format === 'url'}
		{#if /^https?:\/\//i.test(text)}
			<a
				class={cn('min-w-0 break-words underline-offset-2 hover:underline', className)}
				href={text}
				target="_blank"
				rel="noopener noreferrer">{text}</a
			>
		{:else}
			<span class={cn('min-w-0 break-words', className)}>{text}</span>
		{/if}
	{:else}
		<span class={cn('min-w-0 break-words', numeric && 'tabular-nums', className)}>{text}</span>
	{/if}
{/snippet}

{#snippet one(value: Value, from: { readonly [field: string]: Value }, id?: string)}
	<Self
		{ctx}
		kind={declared}
		{value}
		{name}
		row={from}
		class={className}
		{readonly}
		{dense}
		{relation}
		{address}
		{id}
	/>
{/snippet}
{#snippet former()}{#if was}{@render one(was.value, was.row)}{/if}{/snippet}
{#snippet current()}{@render one(v, row, id)}{/snippet}

{#if was && structured}
	<div {id} class={cn('min-w-0', className)}>
		<StructuredData
			{ctx}
			kind={shape ?? (kind.kind === 'json' || kind.kind === 'custom' ? undefined : kind)}
			value={v ?? undefined}
			before={held(was.value) ?? undefined}
			mode="diff"
			{name}
			{row}
			before_row={was.row}
		/>
	</div>
{:else if was}
	<Changed
		{dense}
		was={held(was.value) === null ? undefined : former}
		now={v === null ? undefined : current}
	/>
{:else if v === null || (readonly && Arr.isArray<Value>(v) && v.length === 0)}
	<span {id} class={cn(dense ? 'text-content-tertiary' : 'text-muted-foreground', className)}
		>{t('none')}</span
	>
{:else if readonly && (relation !== undefined || kind.kind === 'ref')}
	{@const arc = arcOf(v)}
	<Picker
		{ctx}
		of={arc?.model ??
			relation?.targets[0] ??
			(kind.kind === 'ref' && typeof kind.to === 'string' ? kind.to : '')}
		value={arc?.id ?? String(v)}
		on_change={() => {}}
		{id}
		readonly
	/>
{:else if kind.kind === 'state' && typeof v === 'string'}
	<span {id} class={cn('inline-flex max-w-full', className)}
		><StateBadge {ctx} state={v} label={words(v, name)} /></span
	>
{:else if kind.kind === 'enum' && (typeof v === 'string' || Arr.isArray<Value>(v))}
	{#if dense && !readonly}
		<span
			{id}
			class={cn('inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5', className)}
			data-enum-list
		>
			{#each Arr.isArray<Value>(v) ? v.map(String) : [v] as item (item)}<span
					class="inline-flex max-w-full min-w-0 items-center gap-1.5"
					data-enum-value={item}
					><span
						class={['size-1.5 shrink-0 rounded-full opacity-85', ENUM_DOT[tone(item)]]}
						aria-hidden="true"
					></span><span class="truncate">{words(item, name)}</span></span
				>{/each}
		</span>
	{:else}
		<span {id} class={cn('inline-flex max-w-full flex-wrap gap-1', className)} data-enum-list>
			{#each Arr.isArray<Value>(v) ? v.map(String) : [v] as item (item)}<Badge
					variant="outline"
					class="font-medium"
					data-enum-value={item}>{words(item, name)}</Badge
				>{/each}
		</span>
	{/if}
{:else if kind.kind === 'currency' && readonly}
	<span {id} class={cn('inline-flex max-w-full', className)}
		><Badge variant="outline" class="font-medium" data-currency-value>{text}</Badge></span
	>
{:else if kind.kind === 'text' && kind.format === 'markdown' && typeof v === 'string'}
	<ReadonlyMarkdown value={v} {id} class={className} />
{:else if kind.kind === 'text' && kind.format === 'cel' && typeof v === 'string'}
	{#if readonly}<div style:height={code_height(v)} data-code-box>
			<CodeEditor
				{id}
				language="javascript"
				wrap
				readonly
				size="fill"
				min_height="0"
				value={v}
				aria-label={name}
			/>
		</div>
	{:else}<code class={cn('font-mono text-xs whitespace-pre-wrap wrap-anywhere', className)} data-cel
			>{v}</code
		>{/if}
{:else if kind.kind === 'bool'}
	{#if readonly}<CopyText {id} text={v === true ? t('yes') : t('no')} />
	{:else if dense && !v}<span
			role="img"
			class={cn('text-content-tertiary', className)}
			aria-label={t('no')}>{t('none')}</span
		>
	{:else}<Icon
			icon={v ? 'lucide:check' : 'lucide:x'}
			class={cn(
				dense ? 'size-3.5' : 'size-4',
				v ? 'text-success' : 'text-muted-foreground',
				className
			)}
			aria-label={v ? t('yes') : t('no')}
			aria-hidden={false}
		/>{/if}
{:else if field?.entry.renderer}
	{@const where = address === undefined ? null : (row[address] ?? null)}
	<span {id} class={cn('min-w-0', readonly && 'text-sm', className)}
		>{#await renderer_of(field.entry.renderer) then Renderer}<Renderer
				{ctx}
				view={{
					mode: 'show',
					...(readonly ? {} : { dense: true as const }),
					name,
					value: v,
					row,
					kind: field.kind,
					...(address === undefined
						? {}
						: { address: { value: typeof where === 'string' ? where : null } })
				}}
			/>{/await}</span
	>
{:else if shape !== undefined}
	<div {id} class={cn('min-w-0', className)}>
		<StructuredData {ctx} kind={shape} value={v} mode="view" {name} {row} />
	</div>
{:else if kind.kind === 'union' && 'arms' in kind && object !== null}
	{@const arm = kind.arms[String(object[kind.by])] ?? {}}
	<Self
		{ctx}
		kind={{ kind: 'object', fields: { [kind.by]: { kind: 'text' }, ...arm } }}
		value={v}
		{name}
		{row}
		{readonly}
		{id}
		class={className}
	/>
{:else if ((kind.kind === 'object' || kind.kind === 'record') && object !== null) || (kind.many === true && Arr.isArray<Value>(v))}
	<div {id} class={cn('min-w-0', className)}>
		<StructuredData {ctx} {kind} value={v} mode="view" {name} {row} />
	</div>
{:else if kind.kind === 'json' && is_json_schema_document(v)}
	<StructuredData {ctx} schema={v} mode="schema" {name} {id} />
{:else if kind.kind === 'json' || kind.kind === 'custom'}
	<div {id} class={cn('min-w-0', className)}>
		<StructuredData {ctx} value={v} mode="view" {name} {row} />
	</div>
{:else if readonly && (kind.kind === 'period' || ((kind.kind === 'date' || kind.kind === 'instant') && (kind.precision === 'year' || kind.precision === 'month' || kind.precision === 'week')))}
	{@const period = kind.kind === 'period'}
	<span data-calendar-value class={cn('flex min-w-0 items-center gap-2 font-normal', className)}>
		<Icon
			icon={period ? 'lucide:calendar-range' : 'lucide:calendar'}
			class="size-4 shrink-0 text-muted-foreground"
		/>
		<CopyText
			tap_to_copy
			{id}
			{text}
			class={cn('items-center', period ? 'text-sm' : 'text-xs pointer-coarse:text-[0.8125rem]')}
		>
			<span class="block truncate" title={text}>{text}</span>
		</CopyText>
	</span>
{:else if readonly}
	<!-- a one-line field's value holds three lines at most; a long text field (a textarea when edited) reads in full -->
	<CopyText
		tap_to_copy={kind.kind !== 'text' || (kind.format !== 'email' && kind.format !== 'url')}
		{id}
		{text}
		clamp={!(kind.kind === 'text' && (kind.max ?? 0) > 200)}
		class={numeric ? 'tabular-nums' : undefined}>{@render inline()}</CopyText
	>
{:else}
	{@render inline()}
{/if}
