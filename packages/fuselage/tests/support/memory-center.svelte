<script lang="ts">
	import { Effect } from 'effect';
	import MemoryCenter from '../../src/shell/command-center/Memory.svelte';
	import type { MemoryNote, MemoryOwner, MemoryUpkeep } from '../../src/protocol/shell-schemas.ts';

	let {
		owners,
		notes,
		upkeep
	}: {
		owners: readonly MemoryOwner[];
		/** Each owner's notes, the workspace's under `''`. */
		notes: { readonly [owner: string]: readonly MemoryNote[] };
		upkeep: { current: MemoryUpkeep; turned: boolean[] };
	} = $props();
	const committed = { kind: 'committed', output: null, records: [] } as const;
	const none = () => Effect.succeed(committed);
</script>

<div class="h-[700px] p-4">
	<MemoryCenter
		locale="en"
		t={(key) => key}
		api={{
			agent: {
				memory_owners: () => Effect.sync(() => ({ owners })),
				memory_of: (owner) => Effect.sync(() => ({ notes: notes[owner ?? ''] ?? [] })),
				memory_upkeep: () => Effect.sync(() => upkeep.current),
				set_memory_upkeep: (on) =>
					Effect.sync(() => {
						upkeep.turned.push(on);
						upkeep.current = { ...upkeep.current, on };
						return upkeep.current;
					}),
				save_memory: none,
				restore_memory: none,
				forget_memory: none
			}
		}}
	/>
</div>
