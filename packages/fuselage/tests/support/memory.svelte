<script lang="ts">
	import { Effect } from 'effect';
	import { Sheet } from '@norbital-ai/ui';
	import Memory from '../../src/shell/agent/Memory.svelte';
	import type { MemoryNote, MemoryScope, SaveMemory } from '../../src/protocol/shell-schemas.ts';

	let {
		kept,
		create,
		save,
		restore,
		forget
	}: {
		kept: () => readonly MemoryNote[];
		create: MemoryScope | null;
		save: (input: SaveMemory) => string | null;
		restore: (id: string) => void;
		forget: (id: string) => void;
	} = $props();
	const committed = { kind: 'committed', output: null, records: [] } as const;
</script>

<Sheet open title="Norbius memory">
	<Memory
		{create}
		about="Norbius reads these in every chat with you."
		locale="en"
		t={(key) => key}
		load={() => Effect.sync(() => ({ notes: kept() }))}
		api={{
			agent: {
				save_memory: (input) =>
					Effect.sync(() => {
						const message = save(input);
						return message === null
							? committed
							: { kind: 'refused', code: 'invalid_input', message };
					}),
				restore_memory: (id) =>
					Effect.sync(() => {
						restore(id);
						return committed;
					}),
				forget_memory: (id) =>
					Effect.sync(() => {
						forget(id);
						return committed;
					})
			}
		}}
	/>
</Sheet>
