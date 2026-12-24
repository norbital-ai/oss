<script lang="ts">
	// LogView's lines: the rows its toolbar leaves, virtualized, following the tail.
	import type { LogViewProps } from './LogView.svelte';
	import { create_stick_to_bottom, virtual_list, watch } from '../behaviors/index.js';
	import Overflow from '../cell/Overflow.svelte';
	import { words_of } from '../client/context.js';
	import { cn, narrowViewport } from '../primitives/utils.js';
	import { ROW_HEIGHT, logPreview, type LogLevel } from './logs.js';

	let {
		ctx,
		rows: shown,
		follow = $bindable(true)
	}: Pick<LogViewProps, 'ctx' | 'rows' | 'follow'> = $props();

	// Fixed-stride O(1) virtualization with directional overscan; rendered via GPU translateY.
	const win = virtual_list({
		count: () => shown.length,
		size: ROW_HEIGHT,
		threshold: 0,
		overscan: 10
	});
	const time = $derived(
		new Intl.DateTimeFormat(words_of(ctx).locale, {
			month: 'short',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
			hour12: false
		})
	);
	const BADGE: Record<LogLevel, string> = {
		debug: 'text-muted-foreground',
		info: 'text-info',
		warn: 'bg-tone-warning-bg text-tone-warning-text',
		error: 'bg-destructive/15 text-destructive'
	};

	const tail = create_stick_to_bottom({ threshold: ROW_HEIGHT * 2, initial: follow });
	watch(
		() => tail.stuck,
		(stuck) => {
			if (follow !== stuck) follow = stuck;
		}
	);
	watch([() => win.total, () => follow], ([, want]) => {
		if (want) tail.scroll_to_bottom();
	});
</script>

<div
	{@attach tail.viewport}
	role="log"
	aria-live="off"
	class="@container min-h-0 flex-1 overflow-auto rounded-md border bg-card font-mono text-xs leading-5 [overflow-anchor:none]"
	data-log-view
>
	<div class="relative" style:height="{win.total}px" {@attach win.anchor}>
		<div class="absolute inset-x-0 top-0" style:transform="translateY({win.before}px)">
			{#each win.slice(shown) as row (row.id)}
				<!-- a row is 22px: a touch floor on its expand button would cover the rows beside it -->
				<div
					class="hover:bg-muted/50 grid h-[22px] grid-cols-[auto_3.5rem_minmax(0,1fr)] items-start gap-x-3 px-3 py-px [--hit-target:0px] @max-md:grid-cols-[3.5rem_minmax(0,1fr)]"
					data-log-level={row.level}
				>
					<time
						class="text-muted-foreground whitespace-nowrap tabular-nums @max-md:hidden"
						datetime={new Date(row.at).toISOString()}>{time.format(new Date(row.at))}</time
					>
					<span class={cn('rounded px-1 text-center text-tiny uppercase', BADGE[row.level])}
						>{row.level}</span
					>
					<code class="min-w-0 [&_span]:whitespace-pre!"
						><Overflow text={row.message} expand={narrowViewport.current ? 'always' : 'never'}
							>{#if row.source}<span class="text-muted-foreground"
									>{row.source}
								</span>{/if}{#each logPreview(row.message) as token, i (i)}<span
									class={token.cls || undefined}>{token.text}</span
								>{/each}</Overflow
						></code
					>
				</div>
			{/each}
		</div>
	</div>
</div>
