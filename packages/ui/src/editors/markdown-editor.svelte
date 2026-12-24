<!--
@component
Markdown as plain text with the `/` block menu and `@` mentions, and an optional Write/Preview switch.
-->
<script lang="ts" module>
	import type { ReadError } from '../client/contract.js';
	import type { Effect as EffectType } from 'effect';
	import type { CommandItem } from './command-menu.js';

	/**
	 * Markdown as text (a textarea, no rich editor) with the command menu: `/` at a line's start offers `commands`
	 * (the Markdown blocks by default), `@` offers `mentions(query)`. `preview` adds a Write/Preview switch; `readonly`
	 * renders the text only (`ReadonlyMarkdown`).
	 */
	export type MarkdownEditorProps = {
		/** The Markdown text. */
		value: string;
		/** Called with the whole text on every keystroke. */
		on_change?(next: string): void;
		/** Renders the text only (`ReadonlyMarkdown`). */
		readonly?: boolean;
		/** Adds a Write/Preview switch above the box. */
		preview?: boolean;
		/** The `/` rows, or a scoped search provider; `[]` turns `/` off. */
		commands?:
			| readonly CommandItem[]
			| ((query: string) => EffectType.Effect<readonly CommandItem[], ReadError | Error>);
		/** Where `/` counts: a line's start (Markdown blocks), or only as the text's first character (an agent command). */
		command_start?: 'line' | 'text' | 'word';
		/** The `@` mention rows for a query; omitted turns `@` off. */
		mentions?(query: string): EffectType.Effect<readonly CommandItem[], ReadError | Error>;
		/** Placeholder of the empty box. */
		placeholder?: string;
		/** Visible text rows (default 8). */
		rows?: number;
		/** The id on the textarea, for `<label for>`; an enclosing `FieldControl` supplies one. */
		id?: string;
		/** Disables the textarea. */
		disabled?: boolean;
		/** Marks the textarea invalid. */
		invalid?: boolean;
		/** Classes for the outer block. */
		class?: string;
		/** Accessible name of the textarea. */
		'aria-label'?: string;
		/** Keydown on the textarea, e.g. to submit on Enter. */
		onkeydown?(event: KeyboardEvent): void;
		/** Paste on the textarea, e.g. to take pasted files. */
		onpaste?(event: ClipboardEvent): void;
		/** The textarea, bindable: a page inserts at its caret (`selectionStart`) or focuses it. */
		textarea?: HTMLTextAreaElement | null;
	};
</script>

<script lang="ts">
	import { Effect } from 'effect';
	import Textarea from '../primitives/textarea/textarea.svelte';
	import TabStrip from '../primitives/tabs/tab-strip.svelte';
	import { claimFieldControl, cn, ui_text } from '../primitives/utils.js';
	import CommandMenu from './command-menu.svelte';
	import { filterItems, type CommandTrigger } from './command-menu.js';
	import { markdownBlocks } from './markdown.js';
	import ReadonlyMarkdown from './readonly-markdown.svelte';

	let {
		value,
		on_change,
		readonly = false,
		preview = false,
		commands,
		command_start = 'line',
		mentions,
		placeholder,
		rows = 8,
		id = claimFieldControl(),
		disabled = false,
		invalid = false,
		class: className,
		'aria-label': ariaLabel,
		onkeydown,
		onpaste,
		textarea: ta = $bindable(null)
	}: MarkdownEditorProps = $props();
	const t = ui_text();
	let tab = $state<'write' | 'preview'>('write');
	const resolvedCommands = $derived(commands ?? markdownBlocks(t));
	const commandItems = (query: string) =>
		typeof resolvedCommands === 'function'
			? resolvedCommands(query)
			: Effect.succeed(filterItems(resolvedCommands, query));
	const triggers = $derived<CommandTrigger[]>([
		...(typeof resolvedCommands !== 'function' && resolvedCommands.length === 0
			? []
			: [
					{
						char: '/',
						start: command_start,
						spaces: typeof resolvedCommands === 'function',
						items: commandItems
					}
				]),
		...(mentions === undefined
			? []
			: [{ char: '@', start: 'word' as const, spaces: true, items: mentions }])
	]);
</script>

{#if readonly}
	<ReadonlyMarkdown {value} class={className} />
{:else}
	<div class={cn('flex min-w-0 flex-col gap-1.5', className)} data-markdown-editor>
		{#if preview}
			<TabStrip
				label="Markdown"
				value={tab}
				items={[
					{ name: 'write', title: t('markdownWrite') },
					{ name: 'preview', title: t('preview') }
				]}
				on_value_change={(next) => (tab = next === 'preview' ? 'preview' : 'write')}
			/>
		{/if}
		{#if tab === 'preview' && preview}
			<ReadonlyMarkdown {value} class="min-h-16 rounded-sm border px-3 py-2" />
		{:else}
			<Textarea
				bind:ref={ta}
				{id}
				{value}
				{rows}
				{placeholder}
				{disabled}
				{onkeydown}
				{onpaste}
				aria-label={ariaLabel}
				aria-invalid={invalid ? 'true' : undefined}
				class="field-sizing-fixed"
				oninput={(e) => on_change?.(e.currentTarget.value)}
			/>
			<CommandMenu textarea={ta} {triggers} />
		{/if}
	</div>
{/if}
