<script lang="ts">
	import type { RecordView, UiContext } from '@norbital-ai/ui';

	let { view }: { view: RecordView<string>; ctx: UiContext } = $props();
	const broken = (model: string): string => {
		throw new Error(`The representation of ${model} is broken.`);
	};
</script>

<p>{broken(view.model)}</p>
