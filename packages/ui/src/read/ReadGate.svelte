<script lang="ts" generics="T">
	import type { UiContext } from '../client/contract.js';
	// Every view's non-ready states in one place: loading, "No access to <label>" (never an empty list) and a named error.
	import type { Snippet } from 'svelte';
	import Alert from '../primitives/alert/alert.svelte';
	import { dissolve } from '../behaviors/handover.js';
	import { fuselage_of } from '../client/context.js';
	import EmptyState from '../primitives/empty-state/EmptyState.svelte';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import TableSkeleton from './TableSkeleton.svelte';
	import { msg } from '../text/messages.js';
	import { type ReadState } from './state.js';

	let {
		ctx,
		state,
		what,
		children,
		skeleton
	}: {
		/** The page context. */
		ctx: UiContext;
		/** The read's state. */
		state: ReadState<T>;
		/** What the view reads, named in its no-access and error states. */
		what: string;
		/** The ready content, given the read's value. */
		children: Snippet<[T]>;
		/** Replaces the default loading skeleton (rows of a table) with the view's own shape (a board's cards). */
		skeleton?: Snippet;
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
</script>

{#if state.kind === 'ready'}
	{@render children(state.value)}
{:else if state.kind === 'loading'}
	<!-- a skeleton the size of the ready view, so it does not jump in -->
	<div
		class="skeleton-in flex min-h-0 min-w-0 flex-1 flex-col"
		role="status"
		aria-busy="true"
		aria-label={msg(fuselage, 'view.loading')}
		data-read="loading"
		out:dissolve
	>
		{#if skeleton}{@render skeleton()}
		{:else}
			<TableSkeleton />
		{/if}
	</div>
{:else if state.kind === 'noAccess'}
	<EmptyState
		icon="lock"
		read="noAccess"
		variant="card"
		title={msg(fuselage, 'view.noAccess', { what })}
	/>
{:else if state.kind === 'error'}
	<Alert variant="destructive" data-read="error">
		<Glyph name="alert" class="size-4" />
		<div class="flex flex-col gap-1 text-sm">
			<p class="font-medium">
				{msg(fuselage, 'view.errorTitle', { what })}
			</p>
			<p class="break-words opacity-90">
				{msg(fuselage, 'view.error', {
					what,
					code: state.code,
					message: state.message
				})}
			</p>
		</div>
	</Alert>
{/if}
