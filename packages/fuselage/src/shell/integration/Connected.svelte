<!--
	A connected instance's details: the facts the host published (the webhook URL, an address, a bot), then its verbs.
	Import start lives under Settings (one home per concern).
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import { Button, confirm_action, Input } from '@norbital-ai/ui';
	import { Cluster, Stack } from '@norbital-ai/ui/layout';
	import type { Json } from '../../decl/values.ts';
	import Facts from './Facts.svelte';
	import { aboutOf, providerOf, sayOf, type IntegrationSetupProps } from './setup.ts';

	let {
		status,
		busy,
		error,
		unpair,
		test,
		reconnect,
		controls = true,
		t,
		locale
	}: Pick<
		IntegrationSetupProps,
		'status' | 'busy' | 'error' | 'unpair' | 'test' | 't' | 'locale'
	> & {
		reconnect: () => void;
		controls?: boolean | undefined;
	} = $props();
	const say = $derived(sayOf(t, locale));
	const c = $derived(status);
	const account = $derived(c !== null && 'account' in c ? c.account : undefined);
	const active = $derived(providerOf(c));
	// `account` is the status line's "Connected as"; the same fact under `about` would be its second copy
	const facts = $derived<(readonly [string, Json])[]>(
		Object.entries(aboutOf(c)).filter(([k, v]) => k !== 'account' || v !== account)
	);
	// a conversation provider tests only when it says it can; any other driver runs its definition's own test
	const testable = $derived(
		c !== null && (c.test !== undefined || c.conversation !== true)
	);
	// a provider with nothing to pair (setup `none`) has nothing to reconnect or disconnect
	const paired = $derived(active?.setup.kind !== 'none');
	let to = $state('');
	let tested = $state(false);
	function send(event: SubmitEvent): void {
		event.preventDefault();
		tested = false;
		fork(
			test(c?.test?.to === undefined ? undefined : to.trim()).pipe(
				Effect.tap(() =>
					Effect.sync(() => {
						tested = true;
					})
				)
			)
		);
	}
</script>

<Stack gap="md" data-setup-view="connected">
	<Facts {facts} {t} />
	<form class="flex flex-col gap-2" onsubmit={send} data-setup-test>
		{#if c?.test?.to !== undefined}
			<label class="flex flex-col gap-1 text-sm">
				<span class="text-label">{say(c.test.to.label)}</span>
				<Input bind:value={to} required />
				{#if c.test.to.hint !== undefined}<span class="text-meta">{say(c.test.to.hint)}</span>{/if}
			</label>
		{/if}
		<Cluster gap="sm">
			{#if testable}<Button variant="outline" type="submit" disabled={busy}
					>{t('Test connection')}</Button
				>{/if}
			{#if paired}
				<Button variant="ghost" disabled={busy} onclick={reconnect} data-reconnect
					>{t('Reconnect')}</Button
				>
			{/if}
			{#if paired && controls}
				<Button
					variant="ghost"
					class="text-destructive"
					disabled={busy}
					data-disconnect
					onclick={() =>
						fork(
							confirm_action({
								title: t('Disconnect {name}?').replace(
									'{name}',
									active === undefined ? (account ?? '') : say(active.label)
								),
								body: t('This logs the account out and deletes its stored credentials.'),
								confirm_label: t('Disconnect'),
								cancel_label: t('Cancel'),
								destructive: true
							}).pipe(Effect.flatMap((confirmed) => (confirmed ? unpair() : Effect.void)))
						)}>{t('Disconnect')}</Button
				>
			{/if}
			{#if tested && !busy && error === null}<span class="text-meta" aria-live="polite"
					>{t('Test passed')}</span
				>{/if}
		</Cluster>
	</form>
</Stack>
