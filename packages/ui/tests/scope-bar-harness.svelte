<script lang="ts">
	import ScopeBar, { type ScopeBarItem } from '../src/model/toolbar/ScopeBar.svelte';

	let {
		showActive = false,
		periodActive = false,
		riskActive = false
	}: {
		showActive?: boolean;
		periodActive?: boolean;
		riskActive?: boolean;
	} = $props();

	const items = $derived<readonly ScopeBarItem[]>([
		{ key: 'show', active: showActive, snippet: showSnippet },
		{ key: 'period', active: periodActive, snippet: periodSnippet },
		{ key: 'risk', active: riskActive, snippet: riskSnippet }
	]);
</script>

{#snippet showSnippet()}
	<button id="scope-show-btn" type="button">Show: Active</button>
{/snippet}
{#snippet periodSnippet()}
	<button id="scope-period-btn" type="button">Period: Year</button>
{/snippet}
{#snippet riskSnippet()}
	<button id="scope-risk-btn" type="button">At risk (12)</button>
{/snippet}

<ScopeBar label="Filters" {items} />
