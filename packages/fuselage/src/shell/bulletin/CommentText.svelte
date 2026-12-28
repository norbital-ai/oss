<!--
@component
Renders a Bulletin comment body with highlighted `@mention` chips and clickable `#number` ticket links.
-->
<script lang="ts">
	import { cardPath, type MentionRef, type TicketRef } from '../../protocol/bulletin.ts';

	let {
		text,
		mentions = [],
		refs = [],
		onNavigate,
		class: className = ''
	}: {
		text: string;
		mentions?: readonly MentionRef[];
		refs?: readonly TicketRef[];
		onNavigate?: (href: string) => void;
		class?: string;
	} = $props();

	type Segment =
		| { readonly kind: 'text'; readonly value: string }
		| { readonly kind: 'mention'; readonly value: string }
		| { readonly kind: 'ticket'; readonly value: string; readonly ref: TicketRef };

	const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

	const segments = $derived.by((): readonly Segment[] => {
		const refByNum = new Map(refs.map((r) => [r.number, r]));
		const mentionLabels = [...new Set(mentions.map((m) => m.label).filter(Boolean))].sort(
			(a, b) => b.length - a.length
		);
		const parts: string[] = [];
		if (refs.length > 0) parts.push(`@?#(?:${refs.map((r) => r.number).join('|')})\\b`);
		if (mentionLabels.length > 0)
			parts.push(`@(?:${mentionLabels.map(escapeRegex).join('|')})`);
		if (parts.length === 0) return [{ kind: 'text', value: text }];

		const pattern = new RegExp(`(${parts.join('|')})`, 'gi');
		const out: Segment[] = [];
		let cursor = 0;
		for (const match of text.matchAll(pattern)) {
			const raw = match[0];
			const start = match.index ?? 0;
			if (start > cursor) out.push({ kind: 'text', value: text.slice(cursor, start) });
			const numMatch = /^@?#(\d+)$/.exec(raw);
			const ref = numMatch ? refByNum.get(Number(numMatch[1])) : undefined;
			if (ref !== undefined) out.push({ kind: 'ticket', value: `#${ref.number}`, ref });
			else out.push({ kind: 'mention', value: raw });
			cursor = start + raw.length;
		}
		if (cursor < text.length) out.push({ kind: 'text', value: text.slice(cursor) });
		return out;
	});
</script>

<p class={['text-sm break-words whitespace-pre-wrap text-foreground', className]}>
	{#each segments as seg, i (i)}
		{#if seg.kind === 'text'}
			{seg.value}
		{:else if seg.kind === 'mention'}
			<span
				class="inline rounded bg-info/15 px-1 py-0.5 font-medium whitespace-nowrap text-info"
			>{seg.value}</span>
		{:else}
			<button
				type="button"
				title={`#${seg.ref.number} · ${seg.ref.title}`}
				onclick={() => onNavigate?.(cardPath(seg.ref.id))}
				class="inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 align-baseline font-mono text-xs font-medium text-foreground transition-colors hover:border-foreground/30 hover:bg-accent"
			>
				<span>{seg.value}</span>
				<span class="max-w-44 truncate font-sans font-normal text-muted-foreground">
					{seg.ref.title}
				</span>
			</button>
		{/if}
	{/each}
</p>
