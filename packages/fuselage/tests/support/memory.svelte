<script lang="ts">
	import { Effect } from 'effect';
	import { Sheet } from '@norbital-ai/ui';
	import Memory from '../../src/shell/agent/Memory.svelte';
	import type { MemoryNote, MemoryScope, SaveMemory } from '../../src/protocol/shell-schemas.ts';

	let {
		kept,
		scope,
		editable,
		save,
		forget
	}: {
		kept: () => readonly MemoryNote[];
		scope: MemoryScope;
		editable: boolean;
		save: (input: SaveMemory) => string | null;
		forget: (id: string) => void;
	} = $props();
</script>

<Sheet open title="Norbius memory">
	<Memory
		{scope}
		{editable}
		locale="en"
		t={(key) => key}
		api={{
			agent: {
				memory: () => Effect.sync(() => ({ notes: kept() })),
				save_memory: (input) =>
					Effect.sync(() => {
						const message = save(input);
						return message === null
							? { kind: 'committed', output: null, records: [] }
							: { kind: 'refused', code: 'invalid_input', message };
					}),
				forget_memory: (id) =>
					Effect.sync(() => {
						forget(id);
						return { kind: 'committed', output: null, records: [] };
					})
			}
		}}
	/>
</Sheet>
