<!--
	@component One connection as a plugin-style card driven by the shared connection FSM:
	icon + title + status badge (Not yet installed → Not connected → Connecting/Pairing → Connected / Disconnected / Error)
	+ concise description + a connected account's health (a dot and one line opening its details: link, syncs, sends)
	+ a single primary CTA whose label and action follow the current state, plus a Manage/Settings
	action for installed records. Pairing, settings, and message history open cleanly inside a full-height tabbed Sheet
	(or inline inside Settings detail tabs) with zero layout shift between tabs.
-->
<script lang="ts">
	import { tourAnchor } from '../shell/tour-dom.ts';
	import { Effect } from 'effect';
	import { untrack, type ComponentProps, type Snippet } from 'svelte';
	import { fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Button, confirm_action, format, Icon, Popover, Sheet, Spinner, Tabs } from '@norbital-ai/ui';
	import { Cluster, Inline, Scroll, Stack, Surface } from '@norbital-ai/ui/layout';
	import type { Json } from '../decl/values.ts';
	import type { InstanceState, InstanceStatus, ProviderChoice } from '@norbital-ai/host-api';
	import IntegrationSetup from './IntegrationSetup.svelte';
	import Setup from '../shell/integration/Setup.svelte';
	import { importStartLabel } from '../shell/integration/import-start.ts';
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
	import { shell_zh } from '../shell/i18n.ts';
	import {
		driverIcon,
		driverLabel,
		releaseSignIn,
		reserveSignIn,
		sayOf,
		type IntegrationSetupEntry,
		type IntegrationSetupProps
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
		manage,
		settings,
		history,
		meta,
		presentation = 'sheet',
		t: customT,
		locale = 'en',
		setup,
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
		/** Custom Manage handler (e.g. opening Settings' multi-tab management view). */
		on_manage?: (() => void) | undefined;
		/** Optional extra configuration UI rendered inside the Settings tab (`close` closes the card's Sheet cleanly). */
		manage?: Snippet<[{ close: () => void }]> | undefined;
		/** Optional full-height Settings tab body inside the Sheet. */
		settings?:
			| Snippet<[{ source: IntegrationSetupProps; close: () => void; uninstall?: () => void }]>
			| undefined;
		/** Optional full-height History tab body inside the Sheet. */
		history?: Snippet<[{ close: () => void }]> | undefined;
		/** Optional metadata strip rendered inside the card body (e.g. envoy audience & policies). */
		meta?: Snippet | undefined;
		/** Where setup and management open: `'sheet'` (default) or `'inline'`. */
		presentation?: 'sheet' | 'inline';
		/** Translator for the card's own strings; defaults to Fuselage's built-in strings in `locale`. */
		t?: ((key: string) => string) | undefined;
		/** The viewer's locale (`en` by default), read when no `t` is given. */
		locale?: string;
		/** The definition's own setup component and its props, shown in place of the built-in setup. */
		setup?: IntegrationSetupEntry | undefined;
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
	const relative = $derived(new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }));
	/** How long ago `at` was, in the largest whole unit. */
	const ago = (at: string): string => {
		const seconds = Math.round((Date.parse(at) - Date.now()) / 1000);
		const units: readonly [Intl.RelativeTimeFormatUnit, number][] = [
			['day', 86_400],
			['hour', 3_600],
			['minute', 60]
		];
		const unit = units.find(([, size]) => Math.abs(seconds) >= size);
		return unit === undefined
			? relative.format(0, 'second')
			: relative.format(Math.round(seconds / unit[1]), unit[0]);
	};
	const lineOf = (line: HealthLine): string => {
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
				return t('{count} sent in the last day').replace('{count}', String(line.count));
			case 'healthy':
				return line.since === null
					? t('Healthy')
					: t('Healthy · connected {when}').replace('{when}', ago(line.since));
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

	type SheetTab = 'connection' | 'settings' | 'history';
	type PanelState =
		| null
		| {
				readonly kind: 'pair' | 'manage';
				readonly tab: SheetTab;
				readonly footer: Snippet | null;
		  };
	type OperationState =
		| { readonly _tag: 'idle' }
		| { readonly _tag: 'busy' }
		| { readonly _tag: 'failed'; readonly message: string };

	let panel = $state<PanelState>(null);
	let op = $state<OperationState>({ _tag: 'idle' });
	let transition = $state<'none' | 'paired_now' | 'disconnected_locally'>('none');

	const busy = $derived(op._tag === 'busy');
	const error = $derived(op._tag === 'failed' ? op.message : null);
	const sheetTab = $derived<SheetTab>(panel?.tab ?? 'connection');
	const setupFooter = $derived<Snippet | null>(panel?.footer ?? null);
	const setSetupFooter = (snippet: Snippet | null): void => {
		untrack(() => {
			if (panel !== null && panel.footer !== snippet) panel = { ...panel, footer: snippet };
		});
	};

	const hasSettingsTab = $derived(settings !== undefined || manage !== undefined);
	const hasHistoryTab = $derived(history !== undefined);
	const hasSheetTabs = $derived(hasSettingsTab || hasHistoryTab);

	watch(
		() => id,
		() => {
			if (op._tag === 'failed') op = { _tag: 'idle' };
			transition = 'none';
			if (id === null) panel = null;
		}
	);

	const stateChanged = (
		state: InstanceState | undefined,
		previous: InstanceState | undefined,
		status: InstanceStatus | null
	) => {
		if (state === 'connected') {
			if (previous !== undefined && previous !== 'connected' && previous !== 'reconnecting') {
				transition = 'paired_now';
				if (panel?.kind === 'pair') panel = null;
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
								panel = { kind: 'pair', tab: 'connection', footer: panel?.footer ?? null };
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
		panel = { kind: 'pair', tab: 'connection', footer: panel?.footer ?? null };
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
									panel = null;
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
				title: t('Uninstall {name}?').replace('{name}', displayName),
				body: t('Its credentials, sync progress, conversations and messages are deleted with it.'),
				confirm_label: t('Uninstall'),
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
											panel = null;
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

	function openManage(): void {
		if (on_manage !== undefined) {
			on_manage();
			return;
		}
		if (panel?.kind === 'manage') {
			panel = null;
		} else {
			panel = {
				kind: 'manage',
				tab: hasSettingsTab ? 'settings' : 'connection',
				footer: panel?.footer ?? null
			};
		}
	}

	function closePanel(): void {
		panel = null;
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
				panel = { kind: 'pair', tab: 'connection', footer: panel?.footer ?? null };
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
				openManage();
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
					setupOpen: panel !== null,
					canResume: on_resume !== undefined,
					readonly
				}
	)}
	{@const activeProvider = picked ?? offered[0]}
	{@const health =
		snapshot.phase === 'connected' && id !== null
			? connectionHealth({
					stored: instance !== null && instance.id === id ? instance.status : null,
					live: status,
					delivery,
					sync: syncRead._tag === 'loaded' ? syncRead.health : undefined
				})
			: null}

	<Surface
		as="section"
		tone="card"
		padding="md"
		radius="overlay"
		class="flex min-w-0 flex-col justify-between gap-4 transition-colors hover:border-border-control"
		data-connector={driver}
		data-connector-phase={snapshot.phase}
	>
		<Stack gap="sm" class="min-w-0">
			<div class="flex items-start justify-between gap-3">
				<div class="flex min-w-0 items-center gap-3">
					<span class="grid size-9 shrink-0 place-items-center rounded-control border border-border bg-background">
						<Icon name={displayIcon} class="size-5" />
					</span>
					<div class="min-w-0">
						<p
							{@attach tourAnchor(
								providers_ready && (available || instance !== null) && !readonly
									? tourId
									: undefined
							)}
							class="truncate text-sm font-medium text-foreground"
						>
							{displayName}
						</p>
						{#if snapshot.phase === 'connected' && snapshot.account !== null && snapshot.account !== ''}
							<p class="truncate text-meta" data-connection-success={transition === 'paired_now' ? '' : undefined}>
								{snapshot.account}
							</p>
						{:else if !available}
							<p class="truncate text-meta">{t('Not available on this host')}</p>
						{/if}
					</div>
				</div>
				{@render statusBadge(snapshot.label, snapshot.tone, snapshot.phase)}
			</div>

			{#if displayDescription !== ''}
				<p class="line-clamp-2 text-meta">{displayDescription}</p>
			{/if}

			{#if health !== null}
				{@const line = lineOf(health.line)}
				<Popover.Root
					on_open_change={(open) => {
						if (open) readSync();
					}}
				>
					<Popover.Trigger
						class="inline-flex min-w-0 max-w-full items-center gap-1.5 self-start rounded-sm text-xs text-muted-foreground outline-hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
						aria-label={t('Health details')}
						title={line}
						data-connection-health={health.tone}
					>
						<span class="size-1.5 shrink-0 rounded-full {DOT_CLASS[health.tone]}" aria-hidden="true"></span>
						<span class="truncate">{line}</span>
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
			{/if}

			{#if meta !== undefined}
				{@render meta()}
			{/if}

			{#if snapshot.phase === 'error' && snapshot.detail !== null && panel === null}
				<p role="alert" class="line-clamp-2 text-xs text-destructive" data-connector-error>
					{t(snapshot.detail)}
				</p>
			{/if}

			{#if snapshot.phase === 'connected' && status !== null && activeProvider?.import_start !== undefined}
				<p class="text-meta wrap-anywhere" data-import-start-active>
					{t('Import start')}: {importStartLabel(status.import_start, t, locale)}
				</p>
			{/if}
		</Stack>

		<div class="flex items-center justify-between gap-2 border-t border-border/60 pt-3">
			<div class="flex min-w-0 items-center gap-1">
				{#if id !== null && (on_manage !== undefined || hasSheetTabs || (presentation === 'inline' && on_delete !== undefined && !readonly))}
					<Button
						variant="ghost"
						size="icon"
						hint={t('Manage')}
						aria-label={t('Manage')}
						aria-expanded={panel?.kind === 'manage'}
						data-manage
						onclick={openManage}
					>
						<Icon name="lucide:settings-2" class="size-4" />
					</Button>
				{/if}
			</div>
			<div class="flex shrink-0 items-center gap-2">
				{#if !readonly || snapshot.cta.action === 'manage' || snapshot.cta.action === 'continue'}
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

		{#if presentation === 'inline' && panel !== null && source !== null}
			<div class="border-t border-border pt-4" data-connector-panel={panel.kind}>
				<Stack gap="md">
					<Setup {...source} {setup} error={error ?? source.error} controls={false} />
					{#if manage !== undefined}
						<div class="border-t border-border pt-4">
							{@render manage({ close: closePanel })}
						</div>
					{/if}
					{#if on_delete !== undefined && !readonly}
						<div class="flex justify-end border-t border-border pt-3">
							<Button
								variant="ghost"
								class="text-destructive"
								disabled={working}
								data-uninstall
								onclick={() => uninstallConnection(displayName)}
							>
								{t('Uninstall')}
							</Button>
						</div>
					{/if}
				</Stack>
			</div>
		{/if}
	</Surface>

	{#if presentation === 'sheet' && source !== null}
		{@const onConnectionTab = !hasSheetTabs || sheetTab === 'connection'}
		{@const hasCardActions =
			!readonly &&
			(snapshot.phase === 'connecting' ||
				snapshot.phase === 'connected' ||
				on_delete !== undefined)}
		{@const hasFooter = panel !== null && onConnectionTab && (hasCardActions || setupFooter !== null)}
		{@const canUninstall = on_delete !== undefined && !readonly}
		{#snippet sheetFooter()}
			<Cluster gap="sm" align="center">
				{#if !readonly}
					{#if snapshot.phase === 'connecting'}
						<Button
							variant="outline"
							disabled={working}
							data-cancel-setup
							onclick={() => unpairConnection(false, displayName, source)}
						>
							{t('Cancel pairing')}
						</Button>
					{:else if snapshot.phase === 'connected'}
						<Button
							variant="ghost"
							class="text-destructive"
							disabled={working}
							data-disconnect
							onclick={() => unpairConnection(true, displayName, source)}
						>
							{t('Disconnect')}
						</Button>
					{/if}
					{#if on_delete !== undefined}
						<Button
							variant="ghost"
							class="text-destructive"
							disabled={working}
							data-uninstall
							onclick={() => uninstallConnection(displayName)}
						>
							{t('Uninstall')}
						</Button>
					{/if}
				{/if}
			</Cluster>
			{#if setupFooter !== null}
				{@render setupFooter()}
			{/if}
		{/snippet}
		{#snippet connectionTabBody()}
			<Scroll name={`connection-setup-${driver}`} size="fill" layout="stack" gap="md">
				<div class="flex min-h-full min-w-0 flex-1 flex-col gap-4">
					{#if snapshot.phase === 'connected' && snapshot.account !== null && snapshot.account !== ''}
						<p class="text-sm text-muted-foreground">
							{t('Connected as {as}').replace('{as}', snapshot.account)}
						</p>
					{/if}
					<Setup
						{...source}
						{setup}
						error={error ?? source.error}
						controls={false}
						on_footer={setSetupFooter}
					/>
				</div>
			</Scroll>
		{/snippet}
		{#snippet settingsTabBody()}
			{#if settings !== undefined}
				<div class="flex h-full min-h-0 min-w-0 flex-col">
					{@render settings({
						source,
						close: closePanel,
						...(canUninstall ? { uninstall: () => uninstallConnection(displayName) } : {})
					})}
				</div>
			{:else if manage !== undefined}
				<Scroll name={`connection-manage-${driver}`} size="fill" layout="stack" gap="md">
					{@render manage({ close: closePanel })}
				</Scroll>
			{/if}
		{/snippet}
		{#snippet historyTabBody()}
			{#if history !== undefined}
				<div class="flex h-full min-h-0 min-w-0 flex-col">
					{@render history({ close: closePanel })}
				</div>
			{/if}
		{/snippet}
		<Sheet
			open={panel !== null}
			on_open_change={(open) => {
				if (!open) panel = null;
			}}
			title={displayName}
			memory={`integration-${driver}`}
			footer={hasFooter ? sheetFooter : undefined}
		>
			{#snippet header()}
				<Inline gap="sm" align="center" class="min-w-0">
					<span class="grid size-7 shrink-0 place-items-center rounded-control border border-border bg-background">
						<Icon name={displayIcon} class="size-4" />
					</span>
					<h2 class="truncate text-heading">{displayName}</h2>
					{@render statusBadge(snapshot.label, snapshot.tone, snapshot.phase)}
				</Inline>
			{/snippet}

			{#if panel !== null}
				<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-connector-panel={panel.kind}>
					{#if hasSheetTabs}
						<Tabs
							orientation="horizontal"
							value={sheetTab}
							on_value_change={(next) => {
								if (next === 'connection' || next === 'settings' || next === 'history') {
									if (panel !== null && panel.tab !== next) panel = { ...panel, tab: next };
								}
							}}
							tabs={[
								{
									name: 'connection',
									title: t('Connection'),
									icon: 'concept:integrations',
									body: connectionTabBody,
									keep_alive: true
								},
								...(hasSettingsTab
									? [
											{
												name: 'settings',
												title: t('Settings'),
												icon: 'lucide:settings-2',
												body: settingsTabBody,
												keep_alive: true as const
											}
										]
									: []),
								...(hasHistoryTab
									? [
											{
												name: 'history',
												title: t('History'),
												icon: 'lucide:messages-square',
												body: historyTabBody,
												keep_alive: true as const
											}
										]
									: [])
							]}
						/>
					{:else}
						{@render connectionTabBody()}
					{/if}
				</div>
			{/if}
		</Sheet>
	{/if}
{/snippet}

{#if setupClient === null}
	{@render card(null)}
{:else}
	<IntegrationSetup client={setupClient} on_state_change={stateChanged} {t} {locale}>
		{#snippet children(source)}{@render card(source)}{/snippet}
	</IntegrationSetup>
{/if}
