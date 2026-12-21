<script lang="ts">
	import Sheet from '../src/primitives/sheet/sheet.svelte';
	let { memory: initial = 'record:orders' }: { memory?: string } = $props();
	// svelte-ignore state_referenced_locally
	let memory = $state(initial);
	export function setMemory(next: string) {
		memory = next;
	}
</script>

<Sheet open {memory} title="A record">body</Sheet>
