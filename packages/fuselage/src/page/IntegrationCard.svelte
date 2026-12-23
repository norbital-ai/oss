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
	import { Button, confirm_action, format, Icon, Popover, Spinner } from '@norbital-ai/ui';
	import { Stack, Surface } from '@norbital-ai/ui/layout';
	import type { Json } from '../decl/values.ts';
	import type { InstanceState, InstanceStatus, ProviderChoice } from '@norbital-ai/host-api';
	import IntegrationSetup from './IntegrationSetup.svelte';
	import Setup from '../shell/integration/Setup.svelte';
	import type { IntegrationClient } from './integrations.ts';
	import type { SyncHealth } from '../engine/sync/health-schema.ts';
	import type { Delivery } from '../shell/settings/data.ts';
	import {
		connectionHealth,
		decodeStoredStatus,
		resolveConnectionState,
		type ConnectionAction,
		type ConnectionTone,
		type HealthGroup,
		type HealthLine,
		type HealthValue
	} from './connection-fsm.ts';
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
			readonly status: Json | null;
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
		customT ?? ((key: string) => (locale.toLowerCase().startsWith('zh') ? (shell_zh()[key] ?? key) : key))
	);

	const BADGE_CLASS: { readonly [tone in ConnectionTone]: string } = {
		neutral: 'border-tone-neutral-border bg-tone-neutral-bg text-tone-neutral-text',
		info: 'border-tone-info-border bg-tone-info-bg text-tone-info-text',
		success: 'border-tone-success-border bg-tone-success-bg text-tone-success-text',
		warning: 'border-tone-warning-border bg-tone-warning-bg text-tone-warning-text',
		destructive: 'border-tone-destructive-border bg-tone-destructive-bg text-tone-destructive-text'
	};
	const DOT_CLASS: { readonly [tone in ConnectionTone]: string } = {
		neutral: 'bg-muted-foreground/60',
		info: 'bg-info animate-pulse',
		success: 'bg-success',
		warning: 'bg-warning',
		destructive: 'bg-destructive'
	};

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
	const HEALTH_GROUPS: readonly { readonly group: HealthGroup; readonly title: string }[] = [
		{ group: 'connection', title: 'Connection' },
		{ group: 'sync', title: 'Sync' },
		{ group: 'sends', title: 'Sends in the last day' }
	];
	const ago = (at: string): string => time_ago(at, locale);
	/** What is wrong with a connected account, as its badge says it; none while it is fine. */
	const troubleOf = (line: HealthLine): string | null => {
		switch (line.kind) {
			case 'sync_failing':
				return t('Sync failing · {when}').replace('{when}', ago(line.since));
			case 'sync_review':
				return t('Needs review');
			case 'sends_failed':
				return t('{count} failed to send in the last day').replace('{count}', String(line.count));
			case 'sends_retrying':
				return t('{count} retrying to send').replace('{count}', String(line.count));
			case 'sent':
			case 'healthy':
				return null;
		}
	};
	const valueOf = (value: HealthValue): string => {
		switch (value.kind) {
			case 'instant':
				return format({ kind: 'instant' }, value.at, { locale });
			case 'count':
				return String(value.count);
			case 'seconds':
				return t('{seconds} s').replace('{seconds}', String(value.seconds));
			case 'text':
				return t(value.text);
		}
	};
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
	const storedStatus = $derived(decodeStoredStatus(instance?.status));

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
			fork(
				settle(
					source !== null
						? source.pair({})
						: client(target).pair({}).pipe(Effect.asVoid)
				)
			);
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

{#snippet statusBadge(label: string, tone: ConnectionTone, phase: string)}
	<span
		class="inline-flex shrink-0 items-center gap-1.5 rounded-badge border px-2 py-0.5 text-xs font-medium {BADGE_CLASS[tone]}"
		data-connector-state={phase}
		role="status"
	>
		<span class="size-1.5 rounded-full {DOT_CLASS[tone]}" aria-hidden="true"></span>
		<span>{t(label)}</span>
	</span>
{/snippet}

{#snippet card(source: IntegrationSetupProps | null)}
	{@const status = source?.status ?? null}
	{@const effectiveProviders =
		status?.providers !== undefined && status.providers.length > 0 ? status.providers : providers}
	{@const offered = effectiveProviders.filter((p) => p.available !== false)}
	{@const available =
		!providers_ready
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
		(status === null ? storedStatus === null || storedStatus.state === 'unpaired' : status.state === 'unpaired')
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
		<!-- one row at every width: what the card is, then what to do with it; the badge drops under the name before they part -->
		<div class="flex min-w-0 items-start gap-3 p-4">
			<div class="flex min-w-0 flex-1 items-start gap-3">
				<span class="grid size-9 shrink-0 place-items-center rounded-control border border-border bg-background">
					<Icon name={displayIcon} class="size-5" />
				</span>
				<Stack gap="xs" class="min-w-0 flex-1">
					<div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
						<p
							{@attach tourAnchor(
								providers_ready && (available || instance !== null) && !readonly ? tourId : undefined
							)}
							class="min-w-0 truncate text-sm font-medium text-foreground"
						>
							{displayName}
						</p>
						{#if health !== null}
							<!-- connected, the badge says how it is doing and opens the rest: one mark, not a badge and a line -->
							{@const trouble = troubleOf(health.line)}
							{@const tone = trouble === null ? snapshot.tone : health.tone}
							<Popover.Root
								on_open_change={(opened) => {
									if (opened) readSync();
								}}
							>
								<!-- a badge keeps its box on a touch screen; its 36px reaches out around it, as a checkbox's does -->
								<Popover.Trigger
									class="relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-badge border px-2 py-0.5 text-xs font-medium outline-hidden [--hit-target:0px] before:absolute before:inset-x-0 before:top-1/2 before:h-9 before:-translate-y-1/2 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:before:content-[''] {BADGE_CLASS[tone]}"
									aria-label={`${trouble ?? t(snapshot.label)} · ${t('Health details')}`}
									data-connector-state={snapshot.phase}
									data-connection-health={health.tone}
								>
									<span class="size-1.5 rounded-full {DOT_CLASS[tone]}" aria-hidden="true"></span>
									<span>{trouble ?? t(snapshot.label)}</span>
								</Popover.Trigger>
							<Popover.Content align="start" class="w-72 max-w-[calc(100vw-2rem)] p-3" data-connection-health-details>
									<Stack gap="md">
										{#each HEALTH_GROUPS as { group, title } (group)}
											{@const facts = health.facts.filter((fact) => fact.group === group)}
											{#if facts.length > 0}
												<Stack gap="xs">
													<h4 class="text-overline">{t(title)}</h4>
													<dl class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
														{#each facts as fact (fact.label)}
															<dt class="text-muted-foreground">{t(fact.label)}</dt>
															<dd class="line-clamp-3 text-right break-words text-foreground tabular-nums">
																{valueOf(fact.value)}
															</dd>
														{/each}
													</dl>
												</Stack>
											{/if}
										{/each}
										{#if syncRead._tag === 'loading'}
											<p role="status" aria-busy="true" class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
												<Spinner class="size-3.5" />{t('Loading…')}
											</p>
										{:else if syncRead._tag === 'failed'}
											<p role="alert" class="line-clamp-3 text-xs break-words text-destructive">{t(syncRead.message)}</p>
										{/if}
									</Stack>
								</Popover.Content>
							</Popover.Root>
						{:else}
							{@render statusBadge(snapshot.label, snapshot.tone, snapshot.phase)}
						{/if}
					</div>
					{#if snapshot.phase === 'connected' && snapshot.account !== null && snapshot.account !== ''}
						<p class="truncate text-meta" data-connection-success={transition === 'paired_now' ? '' : undefined}>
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

			<div class="flex shrink-0 items-center gap-2">
				{#if id !== null && (on_manage !== undefined || details !== undefined)}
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
						disabled={snapshot.cta.disabled || (snapshot.cta.action === 'install' && create === undefined)}
						data-connector-action={snapshot.cta.action}
						data-connect={snapshot.cta.action === 'connect' || snapshot.cta.action === 'reconnect' || snapshot.cta.action === 'retry' || snapshot.cta.action === 'install' ? '' : undefined}
						data-disconnect={snapshot.cta.action === 'disconnect' ? '' : undefined}
						data-cancel-setup={snapshot.cta.action === 'cancel' ? '' : undefined}
						onclick={() => runAction(snapshot.cta.action, displayName, effectiveProviders, source)}
					>
						{t(snapshot.cta.label)}
					</Button>
				{/if}
			</div>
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
