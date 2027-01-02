<!--
	A held `connect` call: the connection's own setup, as Settings → Connections draws it, for the step only the person can
	do (a credential, a sign-in, a pairing code). Once the host reports it connected the turn resumes, and the agent reads
	the connection's state from the server; what is typed here goes to the host, never to the agent.
-->
<script lang="ts" module>
	import { Schema } from 'effect';

	const decodeHeldConnect = Schema.decodeUnknownOption(
		Schema.Struct({ instance: Schema.String, integration: Schema.String })
	);
</script>

<script lang="ts">
	import { Option, Predicate } from 'effect';
	import { SYSTEM_UI, setupRequest, systemUiPath } from '../../protocol/system-ui.ts';
	import { Button } from '@norbital-ai/ui';
	import { Cluster } from '@norbital-ai/ui/layout';
	import type { Json } from '../../decl/values.ts';
	import type { ShellApi } from '../api-types.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import IntegrationSetup from '../../page/IntegrationSetup.svelte';
	import { based } from '../nav.ts';
	import { driverLabel } from '../integration/setup.ts';

	let {
		api,
		input,
		busy,
		problem,
		answer,
		t,
		integration_ui,
		locale
	}: {
		api: Pick<ShellApi, 'integration'>;
		/** A native setup request or the instance awaiting private pairing. */
		input: Json;
		busy: boolean;
		problem: string | null;
		/** Resume after setup or decline. Only a server read proves connection. */
		answer: (done: boolean) => void;
		t: (key: string) => string;
		/** The definition's own `+integration.svelte`, drawn here as Settings draws it. */
		integration_ui?: ShellFuselage['integration_ui'] | undefined;
		locale?: string | undefined;
	} = $props();
	const request = $derived(
		Predicate.isObject(input)
			? setupRequest(input['setup'], input['record'], input['integration'], {
					name: input['name'],
					configuration: input['configuration']
				})
			: undefined
	);
	const held = $derived(Option.getOrUndefined(decodeHeldConnect(input)));
	const client = $derived(held === undefined ? undefined : api.integration(held.instance));
	const ui = $derived(held === undefined ? undefined : integration_ui?.(held.integration));
</script>

{#if request}
	<p class="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
		{t(SYSTEM_UI[request.capability].label)}
		{#if 'integration' in request}<bdi>{driverLabel(request.integration, t)}</bdi>{/if}
		{#if 'name' in request && request.name !== undefined}<bdi class="text-muted-foreground"
				>{request.name}</bdi
			>{/if}
		{#if 'record' in request}
			<bdi class="text-muted-foreground"
				>{Predicate.isObject(input) && typeof input['target'] === 'string'
					? input['target']
					: request.record}</bdi
			>
		{/if}
	</p>
	<p class="mt-1 text-sm text-muted-foreground">
		{t('Complete setup in the new tab, then return here. Keep credentials out of chat.')}
	</p>
{:else if client !== undefined}
	<p class="text-sm font-medium text-foreground">
		{t('Connect {integration}').replace('{integration}', driverLabel(held?.integration ?? '', t))}
	</p>
	<div class="mt-2" data-connect-setup>
		<IntegrationSetup
			{client}
			{t}
			{ui}
			{...locale === undefined ? {} : { locale }}
			on_state_change={(state) => {
				if (state === 'connected' && !busy) answer(true);
			}}
		/>
	</div>
{/if}
<Cluster gap="sm" class="mt-3" align="center">
	{#if request && !busy}
		<Button href={based(systemUiPath(request))} target="_blank" rel="noopener noreferrer"
			>{t('Open setup')}</Button
		>
		<Button variant="outline" onclick={() => answer(true)}>{t('Resume chat')}</Button>
	{/if}
	<Button variant="ghost" disabled={busy} onclick={() => answer(false)}>{t('Decline')}</Button>
	{#if busy}<span class="text-xs text-muted-foreground" role="status"
			>{t('Working on it… you can keep using the app.')}</span
		>{/if}
</Cluster>
{#if problem !== null}<p class="mt-2 text-sm text-destructive" role="alert">{t(problem)}</p>{/if}
