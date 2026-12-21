<!--
@component
`Editor` loaded on first use: a view that only sometimes edits (a table cell, a filter, a bulk update, a structured
value) keeps every kind's input out of its page's startup. Once loaded it renders at once; until then it holds one
control's height.
-->
<script lang="ts" module>
	import type { Component } from 'svelte';
	import type { EditorProps } from './editor.svelte';

	type Loaded = Component<EditorProps>;
	let loaded: (() => Loaded) | undefined;
	let loading: Promise<Loaded> | undefined;
	/** The editor's own module, as it loads however it was imported (a form imports it outright): it renders at once. */
	export function editor_loaded(editor: () => Loaded): void {
		loaded = editor;
	}
	/** Starts loading the editor once (an editable view calls it ahead of its first edit); a failed load retries next call. */
	export function load_editor(): Promise<Loaded> {
		loading ??= import('./editor.svelte').then(
			(module) => module.default,
			(cause: unknown) => {
				loading = undefined;
				throw cause;
			}
		);
		return loading;
	}
</script>

<script lang="ts">
	const props: EditorProps = $props();
	const ready = loaded?.();
	const pending = ready === undefined ? load_editor() : undefined;
</script>

{#if ready !== undefined}
	{@const Editor = ready}
	<Editor {...props} />
{:else if pending !== undefined}
	{#await pending}
		<div class="h-8 w-full pointer-coarse:min-h-11" aria-busy="true"></div>
	{:then Editor}
		<Editor {...props} />
	{:catch error}
		<p role="alert" class="text-xs text-destructive">
			{error instanceof Error ? error.message : String(error)}
		</p>
	{/await}
{/if}
