<!-- A quiet square button that is only its glyph; `label` names it to a screen reader and on hover. -->
<script lang="ts">
	import { Button, Icon, type ButtonProps } from '@norbital-ai/ui';

	let {
		label,
		icon,
		icon_class = 'size-3.5',
		ref = $bindable(null),
		children,
		...rest
	}: ButtonProps & { label: string; icon: string; icon_class?: string } = $props();
</script>

<Button bind:ref size="icon" variant="ghost" aria-label={label} title={label} {...rest}>
	<Icon name={icon} class={icon_class} />{@render children?.()}
</Button>
