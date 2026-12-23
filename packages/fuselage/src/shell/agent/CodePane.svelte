<!-- Code or text a step carried, read-only, in a pane that scrolls past its own height. -->
<script lang="ts">
	import { CodeEditor } from '@norbital-ai/ui';

	let {
		value,
		label,
		pane,
		language = 'plaintext',
		class: className = 'max-h-56 rounded-md'
	}: {
		value: string;
		label: string;
		pane: string;
		language?: 'javascript' | 'json' | 'plaintext';
		class?: string;
	} = $props();
</script>

<div class="overflow-auto text-micro {className}" data-step-pane={pane}>
	<CodeEditor {value} {language} readonly wrap min_height="0" aria-label={label} />
</div>
