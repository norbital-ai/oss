<!--
@component
An app page's shell: what it names itself, header actions, and the page body in the shared inset.
Every `+<page>.page.svelte` renders inside one. The hero above it is the app's own (`+app.ts`: title, description, icon,
banner) and stays the same across its pages: a page's title names it to the browser. Only a page with no app in the
viewer's navigation, a visitor's, puts its own title, description, icon and banner there.
@example
<AppShell icon="lucide:briefcase" title={ctx.t('jobs.title')} description={ctx.t('jobs.description')}>
	<Table {ctx} of="jobs" />
</AppShell>
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';

	/** `page` wraps the body in the shared inset; `full` leaves it edge to edge (tab strips, full-bleed surfaces). */
	type AppShellVariant = 'page' | 'full';

	/** The props of `AppShell`. */
	interface AppShellProps {
		/** Icon name (for example `lucide:cpu`), in a visitor page's hero. */
		icon: string;
		/** Page title, in the document head and a visitor page's hero. */
		title: string;
		/** Page description, in the document head and a visitor page's hero. */
		description: string;
		/** Banner artwork for a visitor page's hero and, unless overridden, the app thumbnail. */
		banner?: string;
		/** App card artwork. Defaults to the banner. */
		thumbnail?: string;
		/**
		 * `page` (default) wraps content in the shared inset region so it aligns with the
		 * hero icon leading edge; `full` skips the wrapper for tab strips (which carry their
		 * own matching inset) and full-bleed surfaces.
		 */
		variant?: AppShellVariant;
		/** Header actions the shell places beside the hero title. */
		actions?: Snippet;
		/** The page body; it fills the space below the hero. */
		children: Snippet;
	}
</script>

<script lang="ts">
	import { getAllContexts, onDestroy, onMount } from 'svelte';
	import { offerContexts } from '../record/navigation.js';
	import Bound from './bound.svelte';
	import Cover from './cover.svelte';
	import { get_app_identity_slot } from './app-identity.svelte.js';
	// the page's contexts (its create scope), for a record sheet opened over it by the URL: any model's (`page_contexts`)
	onDestroy(offerContexts('*', getAllContexts()));

	let {
		icon,
		title,
		description,
		banner,
		thumbnail,
		variant = 'page',
		actions,
		children
	}: AppShellProps = $props();
	const artwork = $derived(thumbnail ?? banner);
	// The hero above takes this page's actions, and a visitor page's identity; absent when the shell renders standalone in
	// a test or story
	const slot = get_app_identity_slot();
	onMount(() =>
		slot?.publish({
			get title() {
				return title;
			},
			get description() {
				return description;
			},
			get icon() {
				return icon;
			},
			get banner() {
				return banner;
			},
			get thumbnail() {
				return thumbnail;
			},
			get actions() {
				return actions;
			}
		})
	);
</script>

<svelte:head>
	<!-- under a shell, the shell names the document: this page may stay mounted behind the next -->
	{#if slot === null}<title>{title}</title>{/if}
	<meta name="description" content={description} />
	<meta name="fuselage:icon" content={icon} />
	{#if artwork != null}
		<meta name="fuselage:thumbnail" content={artwork} />
	{/if}
	{#if banner != null}
		<meta name="fuselage:banner" content={banner} />
	{/if}
</svelte:head>

<!--
	Every Layout composition: a Cover whose body is a Box carrying the page inset. The inset
	token is the same one the hero uses, so content aligns with the hero icon leading edge by
	construction — authored apps never set outer padding themselves. Spacing between regions
	belongs to the parent (Stack gap / Cover gap), never margins on the content.
-->
<Cover size="fill">
	{#if variant === 'page'}
		<Bound size="fill" inset>
			{@render children()}
		</Bound>
	{:else}
		{@render children()}
	{/if}
</Cover>
