<!--
@component
The Bulletin: administrators work from the board of every card, a member reads the tickets they sent.
-->
<script lang="ts">
	import type { UiContext } from '@norbital-ai/ui';
	import { AppHeader } from '@norbital-ai/ui/layout';
	import type { Snippet } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import banner from '../assets/banners/command-center.jpg';
	import { base, based, SHELL } from '../nav.ts';
	import { bulletin_api } from './api.ts';
	import ImprovementsSurface from './ImprovementsSurface.svelte';
	import MemberTicketsSurface from './MemberTicketsSurface.svelte';

	let {
		ctx = { ui: { kinds: {} } },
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
	const phone = new MediaQuery('max-width: 47.999rem');
</script>

{#snippet header(description: string, actions?: Snippet)}
	{#if !phone.current}
		<AppHeader
			src={banner}
			icon="lucide:message-square-text"
			title={t('Bulletin')}
			{description}
			{actions}
			class="md:h-24"
		/>
	{/if}
{/snippet}

{#if admin}
	<ImprovementsSurface {ctx} {api} {header} {t} {path} {eventsUrl} {onNavigate} {onConversation} />
{:else}
	<MemberTicketsSurface {api} {header} {t} {path} {eventsUrl} {onNavigate} />
{/if}
