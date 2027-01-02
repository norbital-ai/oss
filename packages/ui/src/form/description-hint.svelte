<!--
@component
A field's description as an info button beside its label: a tap or click opens the text, never a paragraph under the control.
-->
<script lang="ts">
	import * as Popover from '../primitives/popover/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import { cn } from '../primitives/utils.js';

	let {
		text,
		class: className
	}: {
		/** The description, opened in a popover and used as the button's label. */
		text: string;
		/** Extra classes on the button. */
		class?: string;
	} = $props();
</script>

<Popover.Root>
	<Popover.Trigger
		type="button"
		class={cn(
			// the hit area reaches past the box, so a labelled row keeps the label's height while giving touch 44×44px
			'text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent focus-visible:ring-ring/40 relative grid size-5 shrink-0 place-items-center rounded-sm outline-none [--hit-target:0px] before:absolute before:-inset-2.5 pointer-coarse:before:-inset-3 focus-visible:ring-2',
			className
		)}
		aria-label={text}
		title={text}
		data-field-description
	>
		<Glyph name="info" class="size-3.5" />
	</Popover.Trigger>
	<Popover.Content
		side="top"
		align="start"
		class="max-w-80 p-2 text-xs leading-relaxed whitespace-normal"
	>
		{text}
	</Popover.Content>
</Popover.Root>
