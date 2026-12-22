<!--
@component
Names the control after it inside an `InputGroup` of several, so that the row reads label, pick, label, pick. The first
one is the group's own `label`.

@example
<InputGroup label="Period" for="step">
	<Combobox id="step" options={steps} value={step} on_change={pick} />
	<InputGroupLabel for="on">Order date</InputGroupLabel>
	<TimeInput {ctx} id="on" of="date" value={on} on_change={move} />
</InputGroup>
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** Props for `InputGroupLabel`. */
	export type InputGroupLabelProps = {
		/** The id of the control it names. */
		for: string;
		/** The name. */
		children: Snippet;
	};
</script>

<script lang="ts">
	import { cn } from '../utils.js';
	import { ADDON } from './classes.js';

	let { for: htmlFor, children }: InputGroupLabelProps = $props();
</script>

<label
	for={htmlFor}
	data-slot="input-group-addon"
	class={cn(
		ADDON,
		'h-full cursor-pointer border-x border-border-control group-has-[:disabled]/input-group:cursor-not-allowed'
	)}
>
	{@render children()}
</label>
