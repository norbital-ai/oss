<!-- @component One integration instance's setup and health over its client: the provider choice, pairing (a form, a QR or code, an OAuth sign-in), the connected summary, a test, reconnecting and disconnecting. Unboxed: the page that embeds it owns the surface. -->
<script lang="ts">
	import { Effect, Stream } from 'effect';
	import { observe } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { ProtocolFailed } from '../decl/errors.ts';
	import type { Snippet } from 'svelte';
	import type { Json } from '../decl/values.ts';
	import type { ImportStartInput, InstanceState, InstanceStatus } from '@norbital-ai/host-api';
	import Setup from '../shell/integration/Setup.svelte';
	import type { IntegrationSetupEntry, IntegrationSetupProps } from '../shell/integration/setup.ts';
	import type { IntegrationClient } from './integrations.ts';

	let {
		client,
		setup,
		controls = true,
		on_state_change,
		children,
		t = (key: string) => key,
		locale = 'en'
	}: {
		/** The instance's client (`fuselage.integrations` for one connection): its status feed and pairing calls. */
		client: Pick<
			IntegrationClient,
			'instance' | 'status' | 'pair' | 'import_start' | 'unpair' | 'test' | 'watch'
		>;
		/** The definition's own `+integration.svelte`, drawn in place of the generic views. */
		setup?: IntegrationSetupEntry | undefined;
		/** The containing connection row owns reconnecting and disconnecting. */
		controls?: boolean | undefined;
		/** Lifecycle events for a containing connection row, from the same status resource it renders. */
		on_state_change?:
			| ((
					state: InstanceState | undefined,
					previous: InstanceState | undefined,
					status: InstanceStatus | null
			  ) => void)
			| undefined;
		/** A containing connection row can render the shared status and setup controls in its own layout. */
		children?: Snippet<[IntegrationSetupProps]> | undefined;
		/** Translates the setup's English strings (keys are the English text). Default: identity. */
		t?: (key: string) => string;
		/** The locale dates and numbers are formatted in. Default `'en'`. */
		locale?: string;
	} = $props();
	const failure = (e: unknown) =>
		e instanceof Error ? e.message : t('The integration request failed. Try again.');

	const feed = observe(() =>
		Stream.merge(
			Stream.fromEffect(
				client.status().pipe(
					Effect.mapError(
						() =>
							new ProtocolFailed({
								message: t('This integration could not be loaded. Check access and try again.')
							})
					)
				)
			),
			// A dropped SSE socket should not clobber a loaded status with a terminal red error.
			client.watch().pipe(
				Stream.tapError((e) => Effect.logWarning(e)),
				Stream.catch(() => Stream.empty)
			)
		)
	);
	let mutation = $state.raw<{
		owner: typeof client;
		token: symbol;
		state: { readonly _tag: 'busy' } | { readonly _tag: 'failed'; readonly error: string };
	} | null>(null);
	let response = $state.raw<{
		owner: typeof client;
		observed: typeof feed.result;
		status: InstanceStatus;
	} | null>(null);
	const status = $derived(
		response?.owner === client && response.observed === feed.result
			? response.status
			: (feed.current ?? null)
	);
	const error = $derived(
		(mutation?.owner === client && mutation.state._tag === 'failed'
			? mutation.state.error
			: null) ?? (feed.error === undefined ? null : failure(feed.error))
	);
	const busy = $derived(mutation?.owner === client && mutation.state._tag === 'busy');
	watch.pre(
		() => status,
		(current, previous) => on_state_change?.(current?.state, previous?.state, current)
	);
	// Only mutation state is local; reads and their failures belong to the query resource.
	watch(
		() => client,
		() => {
			mutation = null;
			response = null;
		}
	);
	const verb = (
		owner: typeof client,
		operation: Effect.Effect<InstanceStatus, unknown>
	): Effect.Effect<boolean> => {
		const token = Symbol();
		return Effect.gen(function* () {
			if (client !== owner) return false;
			mutation = { owner, token, state: { _tag: 'busy' } };
			const result = yield* Effect.result(operation);
			if (client !== owner || mutation?.token !== token) return false;
			if (result._tag === 'Success') {
				response = { owner, observed: feed.result, status: result.success };
				mutation = null;
				return true;
			}
			mutation = { owner, token, state: { _tag: 'failed', error: failure(result.failure) } };
			return false;
		}).pipe(
			Effect.onInterrupt(() =>
				Effect.sync(() => {
					if (client === owner && mutation?.token === token && mutation.state._tag === 'busy')
						mutation = null;
				})
			)
		);
	};
	const pair = (input?: Json) => {
		const owner = client;
		return verb(owner, owner.pair(input ?? {})).pipe(Effect.asVoid);
	};
	const unpair = () => {
		const owner = client;
		return verb(owner, owner.unpair()).pipe(Effect.asVoid);
	};
	const import_start = (input: ImportStartInput) => {
		const owner = client;
		return verb(owner, owner.import_start(input));
	};
	const test = (to?: string) => {
		const owner = client;
		return verb(owner, owner.test(to === undefined ? {} : { to })).pipe(Effect.asVoid);
	};
</script>

{#if children !== undefined}
	{@render children({
		instance: client.instance,
		status,
		error,
		busy,
		pair,
		import_start,
		unpair,
		test,
		t,
		locale
	})}
{:else}
	<Setup
		instance={client.instance}
		{status}
		{error}
		{busy}
		{pair}
		{import_start}
		{unpair}
		{test}
		{t}
		{locale}
		{setup}
		{controls}
	/>
{/if}
