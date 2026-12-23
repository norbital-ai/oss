<script lang="ts">
	import { Drawer } from '@norbital-ai/ui';
	import { MediaQuery } from 'svelte/reactivity';
	import { Effect } from 'effect';
	import Tour from '../../src/shell/Tour.svelte';
	import Nav from '../../src/shell/Nav.svelte';
	import type { NavModel } from '../../src/shell/model.ts';
	import type { ShellApi } from '../../src/shell/api-types.ts';
	import type { TourMenu, TourTarget } from '../../src/shell/tour.ts';
	let { api, visited }: { api: ShellApi; visited: (href: string) => void } = $props();
	let menu = $state<{ open: TourMenu | null } | null>(null);
	const narrow = new MediaQuery('(max-width: 47.99rem)');
	let drawer = $state(false);
	let tour = $state<{ start(): void } | null>(null);
	/** What the shell's launcher does. */
	export function start() {
		tour?.start();
	}
	const t = (text: string) => text;
	const model: NavModel = {
		workspace: { handle: 'fixture', name: 'Demo', logo: null, switch: null },
		user: { name: 'Staff', role: 'Admin', email: '' },
		sections: [],
		utilities: [
			{
				key: 'settings',
				label: 'Settings',
				icon: null,
				active: false,
				href: '/settings/organization',
				children: [
					{
						key: 'organization',
						label: 'Organization',
						href: '/settings/organization',
						icon: null,
						active: false
					}
				]
			}
		]
	};
	function present(target: TourTarget | null, finish = false) {
		if (narrow.current && !finish) drawer = target !== null;
		menu = finish ? null : { open: target?.menu ?? null };
	}
</script>

{#snippet nav()}
	<Nav {model} {t} expanded tourMenu={menu} on_navigate={visited} on_sign_out={() => Effect.void} />
{/snippet}
{#if narrow.current}
	<Drawer bind:open={drawer} path="/" title="Demo">{@render nav()}</Drawer>
{:else}
	<aside style="width:16rem;height:70vh">{@render nav()}</aside>
{/if}
<Tour
	bind:this={tour}
	{api}
	locale="en"
	{t}
	path="/"
	{present}
	admin={false}
	on_build={null}
	on_feedback={null}
/>
