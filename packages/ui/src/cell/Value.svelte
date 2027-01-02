<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	import { item_kind } from '@norbital-ai/store/kind';
	import { format_value as show, format, inferKind, currencyOf } from '../kinds/kind.js';
	// One stored value, read-only: by its kind through the kit's `Show` when the catalog knows the field, else by shape
	// (files open through `/files`, where the viewer's read grant decides; a mask shows locked).
	import Show from '../kinds/show.svelte';
	import FileCollection from '../kinds/file-collection.svelte';
	import StructuredData from '../kinds/structured-data.svelte';
	import { dataEntries } from '../kinds/structured-data.js';
	import { is_json_schema_document } from '../kinds/json-schema.js';
	import { field_entry } from '../kinds/builtin/index.js';
	import { fill, humanize } from '../text/messages.js';
	import type { Kind } from '../kinds/kind.js';
	import * as Popover from '../primitives/popover/index.js';
	import { ui_text } from '../primitives/utils.js';
	import type { Values } from '../model/types.js';
	import { open_record } from '../record/navigation.js';
	import { optional_fuselage_of } from '../client/context.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { filesOf } from './value.js';
	import Overflow from './Overflow.svelte';
	import CodeEditor from '../editors/code-editor.svelte';
	import { highlighted_line } from '../editors/highlight.svelte.js';
	import { catalogText } from '../text/messages.js';
	import { type Ref } from '../relations/select.js';

	// a relation link's glyph tells one link from many
	let {
		ctx,
		value,
		kind,
		row,
		ref,
		name,
		dense = false,
		link: linked = true
	}: {
		/** The page context. */
		ctx: UiContext;
		/** The stored value. */
		value: import('@norbital-ai/store/kind').Value | undefined;
		/** The field's kind; without it the value shows by its shape. */
		kind?: Kind | undefined;
		/** The row the value is in: its money currency and custom renderers read it. */
		row?: Values;
		/** A relation's target and label (`unref`), shown as a link opening that record; a many-relation shows its first label and a "+N" chip listing the rest. */
		ref?: Ref | undefined;
		/** The field's name, which reaches a custom field's renderer. */
		name?: string;
		/** A table cell or card: a structured value previews its fields and opens the same structured renderer. */
		dense?: boolean;
		/** `false` in a row that opens its own record: a relation shows as text, so a tap never lands on the related record. */
		link?: boolean;
	} = $props();
	const fuselage = $derived(optional_fuselage_of(ctx));
	const uiText = ui_text();
	const text = (
		key: string,
		fallback: string,
		vars: { readonly [name: string]: string | number } = {}
	) => (fuselage === undefined ? fill(fallback, vars) : catalogText(fuselage, key, fallback, vars));
	const files = $derived(filesOf(value ?? null));
	const host = $derived(ctx.ui.kinds);
	const field = $derived(kind === undefined ? undefined : field_entry(kind, host));
	const structured = (k: Kind) => ['json', 'object', 'list', 'record', 'union'].includes(k.kind);
	const inspectKind = $derived(
		kind?.kind === 'json'
			? kind.shape
			: kind?.kind === 'custom' && field?.entry.renderer === undefined
				? field?.entry.shape
				: kind
	);
	const inspectable = $derived(
		dense &&
			value !== null &&
			value !== undefined &&
			field?.entry.renderer === undefined &&
			((inspectKind !== undefined && structured(inspectKind)) ||
				((kind === undefined ||
					kind.kind === 'custom' ||
					(kind.kind === 'json' && kind.shape === undefined)) &&
					files.length === 0 &&
					(Array.isArray(value) || dataEntries(value) !== undefined)))
	);
	function preview(
		held: import('@norbital-ai/store/kind').Value | undefined,
		declared?: Kind,
		depth = 0
	): string {
		if (held === undefined) return uiText('notSet');
		if (held === null) return uiText('nullValue');
		let shape = declared;
		const seen = new Set<Kind>();
		for (let level = 0; shape !== undefined; level++) {
			if (level >= 24 || seen.has(shape)) return shape.label ?? uiText('details');
			seen.add(shape);
			if (shape.kind === 'json' && shape.shape) {
				shape = shape.shape;
				continue;
			}
			if (shape.kind === 'custom') {
				const registered = field_entry(shape, host);
				if (registered?.entry.renderer !== undefined)
					return shape.label ?? registered.entry.label ?? humanize(shape.of);
				if (registered !== undefined) {
					shape = registered.entry.shape;
					continue;
				}
			}
			if (shape.kind === 'union') return shape.label ?? uiText('details');
			break;
		}
		if (Array.isArray(held)) {
			if (held.length === 0) return uiText('emptyList');
			if (depth >= 2)
				return held.length === 1
					? uiText('itemCountOne')
					: fill(uiText('itemCount'), { n: held.length });
			const item = shape?.many === true ? item_kind(shape) : undefined;
			return (
				held
					.slice(0, 2)
					.map((value) => preview(value, item, depth + 1))
					.join(' · ') + (held.length > 2 ? ' …' : '')
			);
		}
		const entries = dataEntries(held);
		if (entries !== undefined) {
			const fields =
				shape?.kind === 'object'
					? Object.entries(shape.fields).filter(([, kind]) => !kind.hidden)
					: Object.keys(entries).map((key): [string, Kind | undefined] => [
							key,
							shape?.kind === 'record' ? shape.of : undefined
						]);
			if (fields.length === 0) return uiText('emptyObject');
			if (depth >= 2) return fill(uiText('fieldCount'), { n: fields.length });
			return (
				fields
					.slice(0, 2)
					.map(
						([key, kind]) =>
							`${kind?.label ?? humanize(key)}: ${preview(entries[key], kind, depth + 1)}`
					)
					.join(' · ') + (fields.length > 2 ? ' …' : '')
			);
		}
		const native = shape && !['json', 'custom'].includes(shape.kind) ? shape : inferKind(held);
		if (native.kind === 'json') return show(held, host.locale) || uiText('emptyText');
		return (
			format(native, held, {
				locale: host.locale,
				zone: host.zone,
				currency: native.kind === 'money' ? currencyOf(native, row, host.currency) : host.currency
			}) || uiText('emptyText')
		);
	}
</script>

{#snippet link(of: string, id: string, text: string, icon?: 'link' | 'links' | 'user')}
	{#if !linked || fuselage === undefined}<span
			class={icon === undefined
				? 'max-w-full truncate'
				: 'border-border/80 bg-muted/50 text-foreground inline-flex max-w-full min-w-0 items-center gap-1 rounded-badge border px-2 py-0.5 text-xs leading-4 font-medium align-middle'}
			>{#if icon !== undefined}<Glyph name={icon} class="size-3 shrink-0 opacity-70" />{/if}<span
				class="max-w-full truncate">{text}</span
			></span
		>{:else}<button
			type="button"
			class={icon === undefined
				? 'text-primary max-w-full truncate text-left underline-offset-4 hover:underline'
				: 'border-border/80 bg-muted/50 text-foreground hover:border-brand/40 hover:bg-brand-muted hover:text-brand-text focus-visible:ring-ring inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1 rounded-badge border px-2 py-0.5 text-left text-xs leading-4 font-medium align-middle transition-colors focus-visible:ring-2 focus-visible:outline-none'}
			data-ref-open={id}
			onclick={(e) => {
				e.stopPropagation();
				open_record(of, id);
			}}
			>{#if icon !== undefined}<Glyph name={icon} class="size-3 shrink-0 opacity-70" />{/if}<span
				class="max-w-full truncate">{text}</span
			></button
		>{/if}
{/snippet}

{#if ref?.items !== undefined}
	{@const [first, ...rest] = ref.items}
	{#if first}
		<span
			class="inline-flex max-w-full min-w-0 items-center gap-1 align-middle"
			data-ref="many"
			title={ref.text}
		>
			{@render link(ref.of, first.id, first.text, 'links')}
			{#if rest.length > 0 && !linked}<span
					class="bg-muted text-muted-foreground shrink-0 rounded-full px-1.5 text-xs leading-5 tabular-nums"
					>+{rest.length}{ref.more ? '+' : ''}</span
				>{:else if rest.length > 0}
				<Popover.Root>
					<Popover.Trigger
						class="hit-expand bg-muted text-muted-foreground hover:text-foreground active:bg-accent shrink-0 rounded-full px-1.5 text-xs leading-5 tabular-nums [--hit-target:0px]"
						aria-label={text('table.moreLinks', 'Show all {n} linked', {
							n: ref.items.length
						})}
						data-ref-more
						onclick={(e: MouseEvent) => e.stopPropagation()}
						>+{rest.length}{ref.more ? '+' : ''}</Popover.Trigger
					>
					<Popover.Content
						align="start"
						class="flex max-h-72 w-[min(15rem,calc(100vw-1rem))] flex-col gap-0.5 overflow-auto p-1.5 text-xs"
						data-ref-list
					>
						{#each ref.items as it (it.id)}
							<span
								class="hover:bg-accent active:bg-accent flex min-w-0 items-center rounded-sm px-2 py-1.5 pointer-coarse:min-h-9"
								>{@render link(ref.of, it.id, it.text)}</span
							>
						{/each}
						{#if ref.more}<p class="text-muted-foreground px-2 py-1">
								{text('table.moreLinked', 'And more — open the record to see all')}
							</p>{/if}
					</Popover.Content>
				</Popover.Root>
			{/if}
		</span>
	{/if}
{:else if ref !== undefined && typeof value === 'string'}
	<span class="inline-flex max-w-full min-w-0 items-center gap-1 align-middle" data-ref="one">
		{@render link(ref.of, value, ref.text, ref.of === 'sys_user' ? 'user' : 'link')}
	</span>
{:else if kind === undefined && (value === null || value === undefined)}
	<span class={dense ? 'text-content-tertiary' : 'text-muted-foreground'}>—</span>
{:else if kind?.kind === 'text' && kind.format === 'cel' && dense && typeof value === 'string'}
	<!-- one highlighted line of an expression; outside a row, expand shows it whole -->
	<Overflow expand={linked ? 'always' : 'never'}>
		<code class="bg-muted rounded-sm px-1.5 py-0.5 font-mono text-xs" data-cel
			>{#each highlighted_line(value) as token, i (i)}<span class={token.class || undefined}
					>{token.text}</span
				>{/each}</code
		>
		{#snippet full()}<CodeEditor
				language="javascript"
				wrap
				readonly
				min_height="2.25rem"
				{value}
				aria-label={name}
			/>{/snippet}
	</Overflow>
{:else if kind?.kind === 'text' && kind.format === 'markdown' && dense && typeof value === 'string'}
	<!-- one line of a stored document: its text, the prose is the record's -->
	{value}
{:else if inspectable && !linked}
	<span class="text-muted-foreground block max-w-full truncate">{preview(value, inspectKind)}</span>
{:else if inspectable}
	<Popover.Root>
		<Popover.Trigger
			class="hover:text-foreground flex max-w-full min-w-0 items-center gap-1 text-left text-muted-foreground"
			aria-label={text('table.inspectValue', 'Inspect {name}', {
				name: name ?? uiText('schemaValue')
			})}
			data-structured-preview
			onclick={(event: MouseEvent) => event.stopPropagation()}
		>
			<span class="truncate">{preview(value, inspectKind)}</span>
			<Glyph name="expand" class="size-3 shrink-0" />
		</Popover.Trigger>
		<Popover.Content
			align="start"
			class="max-h-[min(32rem,80dvh)] w-[min(44rem,calc(100vw-2rem))] overflow-auto"
			data-structured-inspector
		>
			{#if is_json_schema_document(value)}
				<StructuredData {ctx} schema={value} mode="schema" {name} />
			{:else}
				<StructuredData {ctx} kind={inspectKind} {value} mode="view" {name} {row} />
			{/if}
		</Popover.Content>
	</Popover.Root>
{:else if kind !== undefined || typeof value === 'boolean'}
	<!-- a boolean without a catalog kind (a local array's column) is still a check or a cross, not a glyph in text -->
	<Show
		{ctx}
		kind={kind ?? { kind: 'bool' }}
		{value}
		{dense}
		{...row === undefined ? {} : { row }}
		{...name === undefined ? {} : { name }}
	/>
{:else if files.length > 0}
	<FileCollection {ctx} refs={files} />
{:else if dataEntries(value) !== undefined || Array.isArray(value)}
	<StructuredData {ctx} {value} mode="view" {name} {row} />
{:else}
	<span class="min-w-0 break-words">{show(value, fuselage?.locale ?? host.locale)}</span>
{/if}
