<!--
@component
A CodeMirror code editor for JavaScript (also CEL and TypeScript expressions), JSON or plain text. CodeMirror and its
language packs load with the first editor shown, never with a page's startup.
-->
<script lang="ts" module>
	export type { CodeEditorLanguage, CodeEditorProps } from './code-editor-view.svelte';
</script>

<script lang="ts">
	import type { CodeEditorProps } from './code-editor-view.svelte';
	import { claimFieldControl } from '../primitives/utils.js';

	const { id = claimFieldControl(), ...props }: CodeEditorProps = $props();
	const view = import('./code-editor-view.svelte');
</script>

{#await view then { default: View }}
	<View {...props} {id} />
{:catch error}
	<div role="alert" class="flex flex-col gap-1">
		<p class="text-xs text-destructive">
			{error instanceof Error ? error.message : String(error)}
		</p>
		<textarea
			{id}
			aria-label={props['aria-label']}
			aria-labelledby={props['aria-labelledby']}
			readonly={props.readonly}
			value={props.value}
			oninput={(e) => props.on_change?.(e.currentTarget.value)}
			class="min-h-24 w-full rounded-control border bg-surface-input p-2 font-mono text-xs"
		></textarea>
	</div>
{/await}
