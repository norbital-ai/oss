<script lang="ts">
	// One JSON-schema driven value at one width, read or edited: the schema renderer alone, in the frame a page gives it.
	import { Effect, Layer, ManagedRuntime } from 'effect';
	import { onDestroy } from 'svelte';
	import type { UiContext } from '../src/client/contract.js';
	import { mount_edge } from '../src/effect/index.js';
	import type { JsonSchema } from '../src/kinds/json-schema.js';
	import type { Kind, Value } from '../src/kinds/kind.js';
	import StructuredData from '../src/kinds/structured-data.svelte';

	let {
		schema,
		kind,
		value,
		editing,
		width,
		errors
	}: {
		schema?: JsonSchema;
		/** A native kind in place of a schema: the inputs no JSON Schema format names (a file, a relation, tags). */
		kind?: Kind;
		value: Value;
		editing: boolean;
		width: number;
		errors?: ReadonlyMap<string, string>;
	} = $props();
	onDestroy(mount_edge(ManagedRuntime.make(Layer.empty)));
	const ctx: UiContext = {
		ui: {
			kinds: {
				catalog: {},
				query: () => Effect.succeed({}),
				locale: 'en',
				zone: 'UTC',
				currency: 'SGD'
			}
		}
	};
	// svelte-ignore state_referenced_locally -- the harness owns the draft from the first value on
	let held = $state.raw(value);
</script>

<div class="bg-background text-foreground p-3" style="width:{width + 24}px">
	<div style="width:{width}px" data-root>
		<StructuredData
			{ctx}
			{schema}
			{kind}
			value={held}
			mode={editing ? 'edit' : 'view'}
			on_change={editing ? (next) => (held = next) : undefined}
			name="hostile"
			{errors}
		/>
	</div>
</div>
