<!--
	@component One connection, driven by the shared connection FSM: its icon, name and status (Not yet installed → Not
	connected → Connecting/Pairing → Connected / Disconnected / Error), a connected account's health (a dot and one line
	opening its details: link, syncs, sends), one action that follows its state, and its settings. Pairing and `details`
	open in place, inside the card under its own heading: nothing else on the page is replaced. Wide, the card is one row;
	narrow, its actions sit at its foot.
-->
<script lang="ts">
	import { tourAnchor } from '../shell/tour-dom.ts';
	import { Effect } from 'effect';
	import type { ComponentProps, Snippet } from 'svelte';
	import { fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Button, confirm_action, Icon, Spinner } from '@norbital-ai/ui';
	import { Stack, Surface } from '@norbital-ai/ui/layout';
	import type { ConnectionStatus } from '../decl/runtime/connection.ts';
	import type { InstanceState, InstanceStatus, ProviderChoice } from '@norbital-ai/host-api';
	import ConnectionMark from './ConnectionMark.svelte';
	import HealthFacts from './HealthFacts.svelte';
	import IntegrationSetup from './IntegrationSetup.svelte';
	import Setup from '../shell/integration/Setup.svelte';
	import type { IntegrationClient } from './integrations.ts';
	import type { SyncHealth } from '../engine/sync/health-schema.ts';
	import type { Delivery } from '../shell/settings/data.ts';
	import {
		connectionHealth,
		resolveConnectionState,
		troubleOf,
		type ConnectionAction
	} from './connection-fsm.kernel.ts';
	import { shell_zh, time_ago } from '../shell/i18n.ts';
	import {
		driverIcon,
		driverLabel,
		releaseSignIn,
		reserveSignIn,
		sayOf,
		type ConnectionDetailsProps,
		type IntegrationSetupProps,
		type IntegrationUi
	} from '../shell/integration/setup.ts';

	let {
		tourId,
		driver,
		name,
		icon,
		description = '',
		providers = [],
		providers_ready = true,
		instance,
		client,
		create,
		on_delete,
		on_resume,
		on_manage,
		on_pair,
		details,
		open = $bindable(false),
		meta,
		t: customT,
		locale = 'en',
		ui,
		on_state_change,
		readonly = false,
		delivery,
		sync_health
	}: {
		/** Stable walkthrough target for this connection when its setup is available. */
		tourId?: string;
		/** The integration driver supplies the card’s default brand name and icon. */
		driver: string;
		/** Card title; defaults to the primary provider or driver brand name. */
		name?: string | undefined;
		/** Iconify icon name; defaults to the primary provider's or driver's icon. */
		icon?: string | undefined;
		/** Short description shown on the card when no provider description overrides it. */
		description?: string;
		/** What this host offers for this definition, in its order of preference. */
		providers?: readonly ProviderChoice[];
		/** Set `false` while `integration_offers()` is loading so cards never flash unavailable. */
		providers_ready?: boolean;
		/** Durable `sys_integration` row; `null` when not yet installed. */
		instance: {
			readonly id: string;
			readonly status: ConnectionStatus | null;
			readonly active?: boolean;
		} | null;
		/** The installed instance's client, by its id: setup, pairing and health go through it. */
		client: (instance: string) => IntegrationClient;
		/** Creates the `sys_integration` record and returns its id (`null` when delegated to an external sheet). */
		create?: (() => Effect.Effect<string | null, { readonly message: string }>) | undefined;
		/** Deletes the `sys_integration` record (`Uninstall`), returning the card to `Not yet installed`. */
		on_delete?: (() => Effect.Effect<void, { readonly message: string }>) | undefined;
		/** Resumes a paused instance (`active: true`). */
		on_resume?: (() => Effect.Effect<void, { readonly message: string }>) | undefined;
		/** Opens the connection's management somewhere else, in place of `details`. */
		on_manage?: (() => void) | undefined;
		/** Pairs somewhere else, in place of the card's own setup. */
		on_pair?: (() => void) | undefined;
		/** What its settings button opens, inside the card: given the live setup, and Disconnect and Uninstall where the viewer may. */
		details?: Snippet<[ConnectionDetailsProps]> | undefined;
		/** Whether `details` is open; bindable. */
		open?: boolean;
		/** Optional metadata strip rendered inside the card body (e.g. envoy audience & policies). */
		meta?: Snippet | undefined;
		/** Translator for the card's own strings; defaults to Fuselage's built-in strings in `locale`. */
		t?: ((key: string) => string) | undefined;
		/** The viewer's locale (`en` by default), read when no `t` is given. */
		locale?: string;
		/** What the definition draws of its own; its pairing shows in place of the built-in one. */
		ui?: IntegrationUi | undefined;
		/** Called as the connection's state moves (see `IntegrationSetup`). */
		on_state_change?: ComponentProps<typeof IntegrationSetup>['on_state_change'];
		/** Disables mutating CTA actions for read-only viewers. */
		readonly?: boolean;
		/** The account's outbound deliveries over the last day, where the page reads them; its health line counts them. */
		delivery?: Delivery | undefined;
		/** Reads the account's sync health when its health details open; omit where the viewer may not manage it. */
		sync_health?: (() => Effect.Effect<SyncHealth, { readonly message: string }>) | undefined;
	} = $props();

	const t = $derived(
		customT ??
			((key: string) => (locale.toLowerCase().startsWith('zh') ? (shell_zh()[key] ?? key) : key))
	);

	const say = $derived(sayOf(t, locale));

	type SyncRead =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'loading' }
		| { readonly _tag: 'loaded'; readonly health: SyncHealth }
		| { readonly _tag: 'failed'; readonly message: string };
	let syncRead = $state<SyncRead>({ _tag: 'idle' });
	/** Each time the details open, the syncs' health is read afresh. */
	function readSync(): void {
		if (sync_health === undefined) return;
		syncRead = { _tag: 'loading' };
		fork(
			sync_health().pipe(
				Effect.match({
					onFailure: (cause) => {
						syncRead = { _tag: 'failed', message: cause.message };
					},
					onSuccess: (health) => {
						syncRead = { _tag: 'loaded', health };
					}
				})
			)
		);
	}
	const ago = (at: string): string => time_ago(at, locale);
	let made = $state<string | null>(null);
	watch(
		() => instance?.id ?? null,
		(currentId, previousId) => {
			if (currentId !== null && currentId === made) made = null;
			else if (currentId === null && previousId !== null && previousId === made) made = null;
		}
	);
	const id = $derived(instance?.id ?? made);
	const setupClient = $derived(id === null ? null : client(id));
	const storedStatus = $derived(instance?.status ?? null);

	type OperationState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'busy' }
		| { readonly _tag: 'failed'; readonly message: string };

	/** Its setup, while it pairs; `details` is the other thing the card may hold open, and the two never show at once. */
	let pairing = $state(false);
	let op = $state<OperationState>({ _tag: 'idle' });
	let transition = $state<'none' | 'paired_now' | 'disconnected_locally'>('none');

	const busy = $derived(op._tag === 'busy');
	const error = $derived(op._tag === 'failed' ? op.message : null);

	watch(
		() => id,
		() => {
			if (op._tag === 'failed') op = { _tag: 'idle' };
			transition = 'none';
			if (id === null) pairing = open = false;
		}
	);

	const stateChanged = (
		state: InstanceState | undefined,
		previous: InstanceState | undefined,
		status: InstanceStatus | null
	) => {
		if (state === 'connected') {
			// connected with no sign-in to make (a server that asks for none): the window a click kept for one closes
			releaseSignIn();
			if (previous !== undefined && previous !== 'connected' && previous !== 'reconnecting') {
				transition = 'paired_now';
				pairing = false;
			} else if (transition === 'disconnected_locally') {
				transition = 'none';
			}
		} else if (state === 'pairing' || state === 'connecting') {
			transition = 'none';
		} else if (transition === 'paired_now') {
			transition = 'none';
		}
		on_state_change?.(state, previous, status);
	};

	const settle = <A,>(work: Effect.Effect<A, { readonly message: string }>) =>
		Effect.suspend(() => {
			op = { _tag: 'busy' };
			return work.pipe(
				Effect.matchEffect({
					onFailure: (cause) =>
						Effect.sync(() => {
							releaseSignIn();
							op = { _tag: 'failed', message: cause.message };
						}),
					onSuccess: () =>
						Effect.sync(() => {
							op = { _tag: 'idle' };
						})
				}),
				Effect.onInterrupt(() =>
					Effect.sync(() => {
						op = { _tag: 'idle' };
					})
				)
			);
		});

	function install(): void {
		if (busy || create === undefined || readonly) return;
		fork(
			settle(
				create().pipe(
					Effect.tap((createdId) =>
						Effect.sync(() => {
							if (createdId !== null) {
								made = createdId;
								transition = 'none';
								pair();
							}
						})
					)
				)
			)
		);
	}

	function startConnect(
		effectiveProviders: readonly ProviderChoice[],
		source: IntegrationSetupProps | null
	): void {
		const target = id;
		if (target === null || busy || readonly) return;
		op = { _tag: 'idle' };
		transition = 'none';
		pair();
		const offered = effectiveProviders.filter((p) => p.available !== false);
		const sole = effectiveProviders.length === 1 ? offered[0] : undefined;
		if (sole !== undefined && sole.setup.kind === 'oauth') {
			reserveSignIn();
			fork(settle(source !== null ? source.pair({}) : client(target).pair({}).pipe(Effect.asVoid)));
		}
	}

	function unpairConnection(
		connected: boolean,
		displayName: string,
		source: IntegrationSetupProps | null
	): void {
		const target = id;
		if (target === null || busy || readonly) return;
		const ask = connected
			? confirm_action({
					title: t('Disconnect {name}?').replace('{name}', displayName),
					body: t('This logs the account out and deletes its stored credentials.'),
					confirm_label: t('Disconnect'),
					cancel_label: t('Cancel'),
					destructive: true
				})
			: Effect.succeed(true);
		fork(
			ask.pipe(
				Effect.flatMap((confirmed) =>
					confirmed
						? settle(
								Effect.gen(function* () {
									yield* source === null
										? client(target).unpair().pipe(Effect.asVoid)
										: source.unpair();
									transition = connected ? 'disconnected_locally' : 'none';
									pairing = open = false;
								})
							)
						: Effect.void
				)
			)
		);
	}

	function uninstallConnection(displayName: string): void {
		if (busy || on_delete === undefined || readonly) return;
		fork(
			confirm_action({
				title: t('Delete {name}?').replace('{name}', displayName),
				body: t('Its credentials, sync progress, conversations and messages are deleted with it.'),
				confirm_label: t('Delete'),
				cancel_label: t('Cancel'),
				destructive: true
			}).pipe(
				Effect.flatMap((confirmed) =>
					confirmed
						? settle(
								on_delete().pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											made = null;
											pairing = open = false;
											transition = 'none';
										})
									)
								)
							)
						: Effect.void
				)
			)
		);
	}

	function resumeConnection(): void {
		if (busy || on_resume === undefined || readonly) return;
		fork(settle(on_resume()));
	}

	/** Opens the setup, here or where `on_pair` takes it. */
	function pair(): void {
		if (on_pair !== undefined) {
			on_pair();
			return;
		}
		open = false;
		pairing = true;
	}

	function toggleDetails(): void {
		if (on_manage !== undefined) {
			on_manage();
			return;
		}
		pairing = false;
		open = !open;
	}

	function runAction(
		action: ConnectionAction,
		displayName: string,
		effectiveProviders: readonly ProviderChoice[],
		source: IntegrationSetupProps | null
	): void {
		switch (action) {
			case 'install':
				install();
				break;
			case 'connect':
			case 'reconnect':
			case 'retry':
				startConnect(effectiveProviders, source);
				break;
			case 'continue':
				pair();
				break;
			case 'cancel':
				unpairConnection(false, displayName, source);
				break;
			case 'disconnect':
				unpairConnection(true, displayName, source);
				break;
			case 'resume':
				resumeConnection();
				break;
			case 'manage':
				toggleDetails();
				break;
		}
	}
</script>

{#snippet card(source: IntegrationSetupProps | null)}
	{@const status = source?.status ?? null}
	{@const effectiveProviders =
		status?.providers !== undefined && status.providers.length > 0 ? status.providers : providers}
	{@const offered = effectiveProviders.filter((p) => p.available !== false)}
	{@const available = !providers_ready
		? true
		: effectiveProviders.length > 0
			? offered.length > 0
			: status !== null && status.providers !== undefined
				? status.providers.length > 0
				: true}
	{@const picked = status?.providers?.find((p) => p.id === status.provider)}
	{@const heading = picked ?? (effectiveProviders.length === 1 ? effectiveProviders[0] : undefined)}
	{@const displayName =
		name ?? (heading?.name !== undefined ? say(heading.name) : driverLabel(driver, t))}
	{@const displayIcon = icon ?? heading?.icon ?? driverIcon(driver)}
	{@const displayDescription =
		description !== ''
			? description
			: heading?.description !== undefined
				? say(heading.description)
				: ''}
	{@const working = busy || source?.busy === true}
	{@const effectiveStored =
		transition === 'disconnected_locally' &&
		(status === null
			? storedStatus === null || storedStatus.state === 'unpaired'
			: status.state === 'unpaired')
			? { ...(storedStatus ?? {}), state: 'unpaired' as const, code: 'disconnected' }
			: storedStatus}
	{@const snapshot = resolveConnectionState(
		id === null
			? {
					installed: false,
					busy: working,
					error: error ?? source?.error ?? null,
					available,
					readonly
				}
			: {
					installed: true,
					active: instance !== null && instance.id === id ? (instance.active ?? true) : true,
					status,
					storedStatus: effectiveStored,
					busy: working,
					error: error ?? source?.error ?? null,
					available,
					setupOpen: pairing,
					canResume: on_resume !== undefined,
					readonly
				}
	)}
	{@const health =
		snapshot.phase === 'connected' && id !== null
			? connectionHealth({
					stored: instance !== null && instance.id === id ? instance.status : null,
					live: status,
					delivery,
					sync: syncRead._tag === 'loaded' ? syncRead.health : undefined
				})
			: null}

	{@const canUninstall = on_delete !== undefined && !readonly}
	{@const held = id !== null && source !== null}
	{@const hasSettings = id !== null && (on_manage !== undefined || details !== undefined)}
	<!-- Disconnect ends what works: with `details` it waits at their foot, not beside the settings button -->
	{@const acts =
		(!readonly || snapshot.cta.action === 'manage' || snapshot.cta.action === 'continue') &&
		!(snapshot.cta.action === 'disconnect' && details !== undefined)}
	<Surface
		as="section"
		tone="card"
		padding="none"
		radius="overlay"
		class="@container min-w-0"
		data-connector={driver}
		data-connector-phase={snapshot.phase}
	>
		<!-- wide: one row; narrow (<@sm): actions drop into a subtle full-width footer so titles stay readable at 320px -->
		<div class="flex min-w-0 flex-col gap-3 p-4 @sm:flex-row @sm:items-start">
			<div class="flex min-w-0 flex-1 items-start gap-3">
				<span
					class="grid size-9 shrink-0 place-items-center rounded-control border border-border bg-background"
				>
					<Icon name={displayIcon} class="size-5" />
				</span>
				<Stack gap="xs" class="min-w-0 flex-1">
					<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
						<p
							{@attach tourAnchor(
								providers_ready && (available || instance !== null) && !readonly
									? tourId
									: undefined
							)}
							class="min-w-0 truncate text-sm font-medium text-foreground"
						>
							{displayName}
						</p>
						{#if health !== null}
							<!-- connected, the badge says how it is doing and opens the rest: one mark, not a badge and a line -->
							{@const trouble = troubleOf(health.line, t, ago)}
							<ConnectionMark
								tone={trouble === null ? snapshot.tone : health.tone}
								label={trouble ?? t(snapshot.label)}
								hint={t('Health details')}
								on_open={readSync}
								data-connector-state={snapshot.phase}
								data-connection-health={health.tone}
							>
								<Stack gap="md">
									<HealthFacts facts={health.facts} {t} {locale} />
									{#if syncRead._tag === 'loading'}
										<p
											role="status"
											aria-busy="true"
											class="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
										>
											<Spinner class="size-3.5" />{t('Loading…')}
										</p>
									{:else if syncRead._tag === 'failed'}
										<p role="alert" class="line-clamp-3 text-xs break-words text-destructive">
											{t(syncRead.message)}
										</p>
									{/if}
								</Stack>
							</ConnectionMark>
						{:else}
							<ConnectionMark
								tone={snapshot.tone}
								label={t(snapshot.label)}
								data-connector-state={snapshot.phase}
							/>
						{/if}
					</div>
					{#if snapshot.phase === 'connected' && snapshot.account !== null && snapshot.account !== ''}
						<p
							class="truncate text-meta"
							data-connection-success={transition === 'paired_now' ? '' : undefined}
						>
							{snapshot.account}
						</p>
					{:else if !available}
						<p class="truncate text-meta">{t('Not available on this host')}</p>
					{:else if displayDescription !== ''}
						<p class="line-clamp-2 text-meta">{displayDescription}</p>
					{/if}

					{#if meta !== undefined}
						{@render meta()}
					{/if}

					{#if snapshot.phase === 'error' && snapshot.detail !== null && !pairing}
						<p role="alert" class="line-clamp-2 text-xs text-destructive" data-connector-error>
							{t(snapshot.detail)}
						</p>
					{/if}
				</Stack>
			</div>

			{#if hasSettings || acts}
				<div
					class="flex shrink-0 items-center gap-2 @max-sm:w-full @max-sm:justify-end @max-sm:border-t @max-sm:border-border/60 @max-sm:pt-3"
				>
					{#if hasSettings}
						<Button
							variant="ghost"
							size="icon"
							hint={t('Settings')}
							aria-label={t('Settings')}
							aria-expanded={on_manage === undefined ? open : undefined}
							class={open ? 'bg-surface-active' : undefined}
							data-manage
							onclick={toggleDetails}
						>
							<Icon name="lucide:settings-2" class="size-4" />
						</Button>
					{/if}
					{#if acts}
						<Button
							variant={snapshot.cta.variant}
							disabled={snapshot.cta.disabled ||
								(snapshot.cta.action === 'install' && create === undefined)}
							data-connector-action={snapshot.cta.action}
							data-connect={snapshot.cta.action === 'connect' ||
							snapshot.cta.action === 'reconnect' ||
							snapshot.cta.action === 'retry' ||
							snapshot.cta.action === 'install'
								? ''
								: undefined}
							data-disconnect={snapshot.cta.action === 'disconnect' ? '' : undefined}
							data-cancel-setup={snapshot.cta.action === 'cancel' ? '' : undefined}
							onclick={() =>
								runAction(snapshot.cta.action, displayName, effectiveProviders, source)}
						>
							{t(snapshot.cta.label)}
						</Button>
					{/if}
				</div>
			{/if}
		</div>

		{#if held && pairing}
			<div class="border-t border-border p-4" data-connector-panel="pair">
				<Setup {...source} {ui} error={error ?? source.error} controls={false} />
			</div>
		{:else if held && open && details !== undefined}
			<div class="border-t border-border px-4 pb-4" data-connector-panel="details">
				{@render details({
					source,
					...(snapshot.phase === 'connected' && !readonly
						? { disconnect: () => unpairConnection(true, displayName, source) }
						: {}),
					...(canUninstall ? { uninstall: () => uninstallConnection(displayName) } : {})
				})}
			</div>
		{/if}
	</Surface>
{/snippet}

{#if setupClient === null}
	{@render card(null)}
{:else}
	<IntegrationSetup client={setupClient} on_state_change={stateChanged} {t} {locale}>
		{#snippet children(source)}{@render card(source)}{/snippet}
	</IntegrationSetup>
{/if}
