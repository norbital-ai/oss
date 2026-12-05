<script lang="ts">
	import ShortcutHelp from '../src/primitives/shortcut-help/ShortcutHelp.svelte';
	import { register_shortcut_scope, type ShortcutDoc } from '../src/behaviors/shortcuts.svelte.js';

	let {
		scope_id = 'board',
		scope_title = 'Board',
		entries = [
			{ keys: 'mod+k', label: 'Open assistant' },
			{ keys: 'n', label: 'Quick add' }
		],
		show_scope = true
	}: {
		scope_id?: string;
		scope_title?: string;
		entries?: readonly ShortcutDoc[];
		show_scope?: boolean;
	} = $props();

	// svelte-ignore state_referenced_locally
	register_shortcut_scope(scope_id, scope_title, () => (show_scope ? entries : []));
</script>

<input type="text" data-editable-input />
<ShortcutHelp />
