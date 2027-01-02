<script lang="ts">
	import {
		Accordion,
		AutoHeight,
		Badge,
		Button,
		Carousel,
		Dialog,
		Drawer,
		Progress,
		SegmentedControl,
		Sheet,
		Surface,
		Tabs,
		TabStrip,
		Toaster,
		toast
	} from '@norbital-ai/ui';

	let {
		sheetMemory = 'motion-test-sheet',
		initialSheetOpen = false,
		sheetInstant = false,
		sidebarWidth = '0px'
	}: {
		sheetMemory?: string;
		initialSheetOpen?: boolean;
		sheetInstant?: boolean;
		sidebarWidth?: string;
	} = $props();

	let expanded = $state(false);
	let surfaceExpanded = $state(false);
	let segment = $state<'list' | 'board' | 'calendar'>('list');
	let tab = $state('overview');
	let stripTab = $state('all');
	let slideIndex = $state(0);
	// svelte-ignore state_referenced_locally
	let sheetOpen = $state(initialSheetOpen);
	let drawerOpen = $state(false);
	let dialogOpen = $state(false);
	let tunneledModel = $state<'orders' | 'shipments'>('orders');

	const slides: readonly {
		readonly id: string;
		readonly title: string;
		readonly body: string;
		readonly extra: readonly string[];
	}[] = [
		{ id: 'a', title: 'Slide One', body: 'Compact summary card.', extra: [] },
		{
			id: 'b',
			title: 'Slide Two',
			body: 'Taller card with extra lines so auto_height adapts cleanly when switching slides on touch or desktop.',
			extra: [
				'Checklist item 1: Temperature probes calibrated.',
				'Checklist item 2: Seals verified across pallets A–D.',
				'Checklist item 3: Manifest transmitted to customs.'
			]
		},
		{ id: 'c', title: 'Slide Three', body: 'Final slide.', extra: [] }
	];
</script>

<div
	class="flex flex-col gap-4 p-4"
	style="--shell-sidebar-width: {sidebarWidth}"
	data-motion-harness
>
	<AutoHeight
		class="rounded-control border border-border bg-card p-3"
		data-testid="auto-height-box"
	>
		<div class="flex items-center justify-between gap-2">
			<span class="text-sm font-medium">Order Summary</span>
			<Button
				variant="outline"
				data-testid="toggle-auto-height"
				onclick={() => (expanded = !expanded)}
			>
				{expanded ? 'Collapse' : 'Expand'}
			</Button>
		</div>
		{#if expanded}
			<div
				class="mt-3 flex flex-col gap-2 text-xs text-muted-foreground"
				data-testid="auto-height-extra"
			>
				<p>Line 1: Northwind Supply — 24 units ready for dispatch.</p>
				<p>Line 2: Priority courier booked for tomorrow 08:30.</p>
				<p>Line 3: Approved by Operations lead.</p>
			</div>
		{/if}
	</AutoHeight>

	<Surface auto_height tone="card" padding="sm" data-testid="auto-height-surface">
		<div class="flex items-center justify-between gap-2">
			<span class="text-sm font-medium">Surface Card</span>
			<Button
				variant="outline"
				data-testid="toggle-surface"
				onclick={() => (surfaceExpanded = !surfaceExpanded)}
			>
				Toggle
			</Button>
		</div>
		{#if surfaceExpanded}
			<p class="mt-3 text-xs text-muted-foreground">Expanded inside Surface auto_height.</p>
		{/if}
	</Surface>

	<SegmentedControl
		label="View"
		options={[
			{ value: 'list', label: 'List', icon: 'lucide:list' },
			{ value: 'board', label: 'Board', icon: 'lucide:columns-3' },
			{ value: 'calendar', label: 'Calendar', icon: 'lucide:calendar' }
		]}
		value={segment}
		on_change={(next) => (segment = next)}
		data-testid="motion-segmented"
	/>

	<TabStrip
		label="Filter"
		level={2}
		value={stripTab}
		on_value_change={(next) => (stripTab = next)}
		items={[
			{ name: 'all', title: 'All' },
			{ name: 'active', title: 'Active' },
			{ name: 'done', title: 'Done' }
		]}
	/>

	{#snippet tabBody(item: { name: string; title: string })}
		<div class="p-2 text-xs text-muted-foreground" data-testid={`tab-panel-${item.name}`}>
			Panel: {item.title}
		</div>
	{/snippet}

	<div class="h-28">
		<Tabs
			bind:value={tab}
			tabs={[
				{ name: 'overview', title: 'Overview', body: tabBody },
				{ name: 'details', title: 'Details', body: tabBody },
				{ name: 'history', title: 'History', body: tabBody }
			]}
		/>
	</div>

	<Carousel
		items={slides}
		bind:index={slideIndex}
		label="Updates"
		peek
		arrows={true}
		auto_height
		data-testid="motion-carousel"
	>
		{#snippet slide(item)}
			<Surface tone="card" padding="md">
				<div class="flex items-center justify-between gap-2">
					<span class="text-sm font-medium">{item.title}</span>
					<Badge variant="brand">Live</Badge>
				</div>
				<p class="mt-2 text-xs text-muted-foreground">{item.body}</p>
				{#if item.extra.length > 0}
					<ul class="mt-2 flex flex-col gap-1.5 text-xs text-muted-foreground">
						{#each item.extra as line (line)}
							<li>{line}</li>
						{/each}
					</ul>
				{/if}
			</Surface>
		{/snippet}
	</Carousel>

	<Accordion.Root type="single" value="item-1">
		<Accordion.Item value="item-1">
			<Accordion.Trigger>Shipping terms</Accordion.Trigger>
			<Accordion.Content>FOB Singapore, net 30 days.</Accordion.Content>
		</Accordion.Item>
	</Accordion.Root>

	<Progress value={null} aria-label="Syncing" data-testid="indeterminate-progress" />

	<Toaster />

	<div class="flex gap-2">
		<Button data-testid="open-motion-sheet" onclick={() => (sheetOpen = true)}>Open record</Button>
		<Button data-testid="open-motion-drawer" onclick={() => (drawerOpen = true)}>
			Open drawer
		</Button>
		<Button data-testid="open-motion-dialog" onclick={() => (dialogOpen = true)}>
			Open dialog
		</Button>
		<Button
			data-testid="fire-motion-toast"
			onclick={() => toast.success('Saved batch', { description: 'Queued for dispatch.' })}
		>
			Toast
		</Button>
	</div>

	<Dialog.Root bind:open={dialogOpen}>
		<Dialog.Content>
			<Dialog.Header>
				<Dialog.Title>Confirm dispatch</Dialog.Title>
				<Dialog.Description>Releases all queued pallets to Bay 4.</Dialog.Description>
			</Dialog.Header>
		</Dialog.Content>
	</Dialog.Root>

	<Sheet
		bind:open={sheetOpen}
		title={tunneledModel === 'orders' ? 'ORD-2048 · Northwind Supply' : 'SHP-8821 · Cold-Chain'}
		memory={sheetMemory}
		instant={sheetInstant}
	>
		<div class="flex flex-col gap-3 text-sm">
			<p data-testid="sheet-model">Record model: {tunneledModel}</p>
			<Button
				variant="outline"
				data-testid="tunnel-sheet-child"
				onclick={() => (tunneledModel = tunneledModel === 'orders' ? 'shipments' : 'orders')}
			>
				Tunnel record
			</Button>
		</div>
	</Sheet>

	<Drawer bind:open={drawerOpen} path="/operations">
		<nav class="flex flex-col gap-1 p-3 text-sm">
			<a href="/operations">Operations</a>
			<a href="/dispatch">Dispatch</a>
		</nav>
	</Drawer>
</div>
