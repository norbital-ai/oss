<script lang="ts">
	import type { UiContext } from '@norbital-ai/ui';
	import { base, based, SHELL } from '../nav.ts';
	import { bulletin_api } from './api.ts';
	import ImprovementsSurface from './ImprovementsSurface.svelte';
	import MemberTicketsSurface from './MemberTicketsSurface.svelte';

	let {
		ctx,
		t,
		admin,
		hosted,
		path,
		fetcher,
		onNavigate,
		onConversation
	}: {
		ctx?: UiContext | undefined;
		t: (key: string) => string;
		admin: boolean;
		hosted: boolean;
		path: string;
		fetcher?: typeof fetch | undefined;
		onNavigate: (path: string) => void;
		onConversation: ((id: string) => void) | null;
	} = $props();
	const api = $derived(bulletin_api(base(), hosted, fetcher));
	const eventsUrl = $derived(hosted ? based(`${SHELL}/studio/events`) : undefined);
</script>

{#if admin}
	<ImprovementsSurface {ctx} {api} {t} {path} {eventsUrl} {onNavigate} {onConversation} />
{:else}
	<MemberTicketsSurface {api} {t} {path} {eventsUrl} {onNavigate} />
{/if}
