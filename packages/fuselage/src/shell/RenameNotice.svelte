<script lang="ts">
	import type { ShellNotice } from '@norbital-ai/host-api';
	import { Button, Icon, cn } from '@norbital-ai/ui';
	import { attach } from '@norbital-ai/ui/effect';
	import { Clock, Effect } from 'effect';
	import { fill_message } from './i18n.ts';
	import type { Translate } from './model.ts';
	import { readPreference, writePreference } from './preferences.ts';

	let {
		rename,
		preference,
		expanded,
		t
	}: {
		rename: NonNullable<ShellNotice['rename']>;
		preference: string | undefined;
		expanded: boolean;
		t: Translate;
	} = $props();
	const text = $derived(
		fill_message(t('Workspace renamed from {from} to {to}. Update your bookmark to {url}.'), rename)
	);
	const revision = $derived(JSON.stringify([rename.from, rename.to, rename.expiresAt]));
	let hidden = $state(false);
	const dismissed = $derived(readPreference(preference) === revision);
	const expire = attach(() =>
		Effect.gen(function* () {
			const remaining = rename.expiresAt - (yield* Clock.currentTimeMillis);
			if (remaining > 0) yield* Effect.sleep(remaining);
			hidden = true;
		})
	);
	function dismiss() {
		hidden = true;
		writePreference(preference, revision);
	}
</script>

{#if !hidden && !dismissed}
	<div
		{@attach expire}
		data-shell-notice
		role="status"
		title={expanded ? undefined : text}
		aria-label={expanded ? undefined : text}
		class={cn(
			'flex gap-2 rounded-md bg-warning/15 text-xs',
			expanded ? 'items-start py-1.5 pl-2 pr-1' : 'mx-auto size-8 items-center justify-center'
		)}
	>
		<Icon name="lucide:circle-alert" class={cn('size-3.5 shrink-0', expanded && 'mt-0.5')} />
		{#if expanded}
			<span class="min-w-0 flex-1 wrap-anywhere">{text}</span>
			<Button
				type="button"
				variant="ghost"
				size="icon"
				class="shrink-0"
				aria-label={t('Dismiss')}
				onclick={dismiss}
			>
				<Icon name="lucide:x" class="size-4" />
			</Button>
		{/if}
	</div>
{/if}
