<!--
	A sent message with nothing after it yet: one line, as tall as the group of work that takes its place, so the transcript
	never jumps as the message goes from sent to read, queued and running. While it is only being read the line is blank.
-->
<script lang="ts">
	import { watch } from '@norbital-ai/ui/behaviors';
	import { everySecond } from '../seconds.ts';
	import Shimmer from './Shimmer.svelte';
	import { LIVE_DOT } from './view.ts';

	let { working, t }: { working: boolean; t: (key: string) => string } = $props();
	let since = $state(Date.now()),
		now = $state(Date.now());
	watch(
		() => working,
		(counting) => {
			if (!counting) return;
			since = now = Date.now();
			return everySecond((at) => (now = at));
		}
	);
</script>

<li
	class="flex h-7 items-center gap-1.5 text-xs text-muted-foreground pointer-coarse:h-11 {working
		? ''
		: 'invisible'}"
	aria-hidden={!working || undefined}
	data-role="thinking"
	data-thinking={working ? '' : undefined}
>
	<span class={LIVE_DOT}></span>
	<Shimmer class="font-medium">{t('Working…')}</Shimmer>
	<span class="font-mono text-[11px] tabular-nums opacity-75">
		{Math.max(0, Math.floor((now - since) / 1000))}s
	</span>
</li>
