<script lang="ts">
	import { Chart, RecordShell, type RecordView, type UiContext } from '@norbital-ai/ui';

	let { ctx, view }: { ctx: UiContext; view: RecordView } = $props();
</script>

{#if view.mode !== 'create'}
	<RecordShell {ctx} of="report" mode={view.mode} id={view.record.id}>
		<article class="flex max-w-4xl flex-col gap-6">
			<section class="flex flex-col gap-4">
				<h2 class="text-heading">The book at a glance</h2>
				<Chart
					{ctx}
					of={[
						{ date: 'Oct 15', net_assets: 64787065.97 },
						{ date: 'Dec 2', net_assets: 63387707.96 }
					]}
					x="date"
					y="net_assets"
					kind="line"
					title="Net assets over the recent reports"
				/>
				<Chart
					{ctx}
					of={[
						{ label: 'Cash', weight: 94.04 },
						{ label: 'Equity', weight: 5.22 },
						{ label: 'Metal', weight: 0.74 }
					]}
					x="label"
					y="weight"
					kind="bar"
					orientation="horizontal"
					title="Allocation, % of assets"
				/>
			</section>
		</article>
	</RecordShell>
{/if}
