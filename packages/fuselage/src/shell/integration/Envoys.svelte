<!--
	Settings → Connections → Envoys (`/workspace/connection/envoys[/<id>[/<panel>[/<leaf>]]]`):
	Table → Level-1 Representation Sheet (Overview, Channels, Sessions, Activity) → Level-2 Tunneled
	Read-Only Session Transcript (`sessions/<conv-id>`).
	Strict healthy-channel prerequisite: Envoys may only bind workspace channels that are active and
	connected (`isHealthyChannel`); no inline channel creation or pairing exists here.
-->
<script lang="ts">
	import { tourAnchor } from '../tour-dom.ts';
	import { Effect } from 'effect';
	import { create_radio_group, watch } from '@norbital-ai/ui/behaviors';
	import { envoyPolicyHint, type SystemUiIntent } from '../../protocol/system-ui.ts';
	import { attach, fork, observe, observe_once } from '@norbital-ai/ui/effect';
	import {
		Badge,
		Button,
		confirm_action,
		EmptyState,
		Form,
		Icon,
		Sheet,
		Table,
		Tabs,
		toast,
		viewState,
		type Catalog,
		type Offer,
		type UiContext
	} from '@norbital-ai/ui';
	import { Cluster, Grid, Inline, Stack } from '@norbital-ai/ui/layout';
	import { LogViewer } from '@norbital-ai/ui/logs';
	import type { LogLine, LogsRead } from '../../decl/workspace-client.ts';
	import { visible } from '../../page/stream.ts';
	import { listeningScopeOf, type ListeningScope } from '../../engine/integrations/scope.ts';
	import { ConversationsReadAnswer, TranscriptReadAnswer, type ShellApi } from '../api-types.ts';
	import { date_time } from '../i18n.ts';
	import {
		applyPivotFilter,
		BACKEND_FILTER_CAPABILITIES,
		fieldOffers,
		instantRangeOffers,
		LOG_LEVELS,
		logLineToEntry,
		lowerLogWhere
	} from '../logs/entries.ts';
	import type { EnvoyPanel } from '../nav.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { Settings } from '../settings/data.ts';
	import ReadonlyTranscript from '../agent/ReadonlyTranscript.svelte';
	import EnvoyFields from './EnvoyFields.svelte';
	import ListeningScopeEditor from './ListeningScopeEditor.svelte';
	import { driverIcon, driverLabel, isHealthyChannel } from './setup.ts';

	const PAGE = 100;

	let {
		ctx,
		api,
		fuselage,
		settings,
		t,
		locale,
		item = undefined,
		on_navigate,
		on_inspect_policy,
		reload,
		configuration = null
	}: {
		ctx: UiContext;
		api: ShellApi;
		fuselage: ShellFuselage;
		settings: Settings;
		t: (key: string) => string;
		locale: string;
		item?: { readonly id: string; readonly panel?: EnvoyPanel } | undefined;
		on_navigate?: ((href: string, replace?: boolean) => void) | undefined;
		on_inspect_policy?: ((policy: string) => void) | undefined;
		reload: () => Effect.Effect<void>;
		configuration?: SystemUiIntent | null;
	} = $props();

	type Envoy = Settings['envoys'][number];
	type Instance = Settings['instances'][number];
	type Binding = Settings['envoy_channels'][number];

	const offers = observe_once(() =>
		api.integration_offers().pipe(Effect.map((all) => all.filter((o) => o.conversation)))
	);
	const offerOf = (integration: string) =>
		offers.current?.find((offer) => offer.integration === integration);
	const defOf = (integration: string) =>
		settings.integrations.find((def) => def.name === integration);
	const instanceOf = (id: string): Instance | undefined =>
		settings.instances.find((instance) => instance.id === id);
	const bindingsOf = (envoyId: string): readonly Binding[] =>
		settings.envoy_channels.filter((ec) => ec.envoy === envoyId);
	const envoyNameOf = (envoyId: string): string =>
		settings.envoys.find((e) => e.id === envoyId)?.name ?? envoyId;
	const peerBindingsOn = (integrationId: string, excludeBindingId?: string): readonly Binding[] =>
		settings.envoy_channels.filter(
			(ec) => ec.integration === integrationId && ec.id !== excludeBindingId
		);
	const peerNamesOn = (integrationId: string, excludeEnvoyId?: string): readonly string[] =>
		settings.envoy_channels
			.filter((ec) => ec.integration === integrationId && ec.envoy !== excludeEnvoyId)
			.map((ec) => envoyNameOf(ec.envoy));

	const memberChoices = $derived(
		settings.members
			.filter((m): m is typeof m & { id: string } => typeof m['id'] === 'string')
			.map((m) => ({
				id: m['id'],
				name: typeof m['name'] === 'string' ? m['name'] : null,
				email: typeof m['email'] === 'string' ? m['email'] : null,
				phone: typeof m['phone'] === 'string' ? m['phone'] : null
			}))
	);

	// ── Strict healthy-channel prerequisite: active, connected workspace conversation channels only ──
	const healthyChannels = $derived(
		settings.instances.filter((inst) => isHealthyChannel(inst, defOf(inst.integration)))
	);

	type HealthyOption = {
		readonly id: string;
		readonly instance: Instance;
		readonly driver: string;
		readonly label: string;
		readonly icon: string;
		readonly description: string;
	};
	const toHealthyOptions = (excludeIds: ReadonlySet<string>): readonly HealthyOption[] =>
		healthyChannels
			.filter((instance) => !excludeIds.has(instance.id))
			.map((instance) => {
				const offer = offerOf(instance.integration);
				const driver = offer?.driver ?? defOf(instance.integration)?.driver ?? instance.integration;
				const account =
					instance.status?.state === 'connected' && instance.status.account
						? instance.status.account
						: null;
				const peers = peerNamesOn(instance.id);
				const parts = [
					driverLabel(driver, t),
					...(account !== null ? [account] : []),
					...(peers.length > 0
						? [t('Shared with {names}').replace('{names}', peers.join(', '))]
						: [])
				];
				return {
					id: instance.id,
					instance,
					driver,
					label: instance.name,
					icon: offer?.providers[0]?.icon ?? driverIcon(driver),
					description: parts.join(' · ')
				};
			});

	// ── Live Connection status semantic badge (worst-of across bound channels) ──
	type EnvoyConnectionTone = 'good' | 'warn' | 'error' | 'neutral';
	type EnvoyConnectionStatus = { readonly label: string; readonly tone: EnvoyConnectionTone };
	const connectionStatusOf = (envoy: Envoy): EnvoyConnectionStatus => {
		if (!envoy.active) return { label: t('Paused'), tone: 'neutral' };
		const bindings = bindingsOf(envoy.id);
		if (bindings.length === 0) return { label: t('Unbound'), tone: 'neutral' };
		let healthy = 0;
		let paused = 0;
		let trouble = 0;
		for (const binding of bindings) {
			const channel = instanceOf(binding.integration);
			if (channel === undefined || !channel.active || !binding.active) {
				if (channel === undefined) trouble++;
				else paused++;
			} else if (channel.state === 'connected') {
				healthy++;
			} else {
				trouble++;
			}
		}
		if (healthy === bindings.length) return { label: t('Connected'), tone: 'good' };
		if (healthy > 0) return { label: t('Degraded'), tone: 'warn' };
		if (trouble === 0 && paused > 0) return { label: t('Paused'), tone: 'neutral' };
		return { label: t('Disconnected'), tone: 'error' };
	};
	const statusClass = (tone: EnvoyConnectionTone): string =>
		tone === 'good'
			? 'border-tone-success-border bg-tone-success-bg text-tone-success-text'
			: tone === 'warn'
				? 'border-tone-warning-border bg-tone-warning-bg text-tone-warning-text'
				: tone === 'error'
					? 'border-tone-destructive-border bg-tone-destructive-bg text-tone-destructive-text'
					: 'border-border bg-muted/40 text-muted-foreground';

	// ── URL / Sheet state ──
	type ModalSheet =
		| { readonly kind: 'create'; readonly envoyId: ReturnType<typeof crypto.randomUUID> }
		| { readonly kind: 'attach'; readonly envoy: Envoy };
	let modal = $state<ModalSheet | null>(null);
	let localOpen = $state<{ readonly id: string; readonly panel?: EnvoyPanel } | null>(null);
	const activeItem = $derived(on_navigate !== undefined ? (item ?? null) : localOpen);
	const editing_envoy = $derived(
		activeItem === null ? undefined : settings.envoys.find((e) => e.id === activeItem.id)
	);
	const editing_bindings = $derived(
		editing_envoy === undefined ? [] : bindingsOf(editing_envoy.id)
	);

	const goEnvoy = (id: string | null, panelSegment?: string) => {
		if (on_navigate !== undefined) {
			on_navigate(
				id === null
					? '/workspace/connection/envoys'
					: panelSegment === undefined
						? `/workspace/connection/envoys/${encodeURIComponent(id)}`
						: `/workspace/connection/envoys/${encodeURIComponent(id)}/${panelSegment}`
			);
		} else {
			localOpen = id === null ? null : { id };
		}
	};
	const activePanel = $derived<'overview' | 'channels' | 'sessions' | 'activity'>(
		activeItem?.panel?.kind ?? 'overview'
	);
	const openSessionId = $derived(
		activeItem?.panel?.kind === 'sessions' ? (activeItem.panel.session ?? null) : null
	);

	// ── Create & Attach pickers (strictly healthy channels only) ──
	const createChannelOptions = $derived(toHealthyOptions(new Set()));
	const attachChannelOptions = $derived(
		toHealthyOptions(
			new Set(modal?.kind === 'attach' ? bindingsOf(modal.envoy.id).map((b) => b.integration) : [])
		)
	);
	let chosenCreateChannel = $state<string | undefined>(undefined);
	const createChannelId = $derived(
		chosenCreateChannel !== undefined &&
			createChannelOptions.some((o) => o.id === chosenCreateChannel)
			? chosenCreateChannel
			: createChannelOptions[0]?.id
	);
	const createChannelRadio = create_radio_group({
		items: () => createChannelOptions.map((o) => o.id),
		value: () => createChannelId,
		orientation: 'both',
		on_change: (next) => {
			chosenCreateChannel = next;
		}
	});

	let chosenAttachChannel = $state<string | undefined>(undefined);
	const attachChannelId = $derived(
		chosenAttachChannel !== undefined &&
			attachChannelOptions.some((o) => o.id === chosenAttachChannel)
			? chosenAttachChannel
			: attachChannelOptions[0]?.id
	);
	let attaching = $state(false);
	const attachChannelRadio = create_radio_group({
		items: () => attachChannelOptions.map((o) => o.id),
		value: () => attachChannelId,
		orientation: 'both',
		disabled: () => attaching,
		on_change: (next) => {
			chosenAttachChannel = next;
		}
	});

	const openCreate = () => {
		chosenCreateChannel = undefined;
		modal = { kind: 'create', envoyId: crypto.randomUUID() };
	};
	const openAttach = (envoy: Envoy) => {
		chosenAttachChannel = undefined;
		modal = { kind: 'attach', envoy };
	};

	const commitAttach = (envoy: Envoy, channelId: string | undefined) => {
		if (channelId === undefined || attaching) return;
		attaching = true;
		fork(
			fuselage
				.native_act({
					'sys_envoy_channel.create': [{ envoy: envoy.id, integration: channelId }]
				})
				.pipe(
					Effect.flatMap((outcome) =>
						outcome.kind === 'committed'
							? reload().pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											modal = null;
											toast.success(t('Channel attached'));
										})
									)
								)
							: Effect.fail({ message: t('This channel could not be attached.') })
					),
					Effect.ensuring(
						Effect.sync(() => {
							attaching = false;
						})
					)
				),
			(cause) => toast.error(cause.message)
		);
	};

	// ── Listening scope drafts ──
	let scopeDrafts = $state<Record<string, ListeningScope | null>>({});
	let savingBinding = $state<string | null>(null);
	watch(
		() => editing_envoy?.id ?? null,
		() => {
			scopeDrafts = {};
		}
	);
	const storedScopeOf = (binding: Binding): ListeningScope | null =>
		listeningScopeOf(binding.scope);
	const currentScopeOf = (binding: Binding): ListeningScope | null =>
		binding.id in scopeDrafts ? (scopeDrafts[binding.id] ?? null) : storedScopeOf(binding);
	const isDraftDirty = (binding: Binding): boolean =>
		binding.id in scopeDrafts &&
		JSON.stringify(scopeDrafts[binding.id]) !== JSON.stringify(storedScopeOf(binding));
	const setDraftScope = (binding: Binding, scope: ListeningScope | null) => {
		scopeDrafts = { ...scopeDrafts, [binding.id]: scope };
	};
	const resetDraft = (binding: Binding) => {
		const next = { ...scopeDrafts };
		delete next[binding.id];
		scopeDrafts = next;
	};
	const saveBindingScope = (binding: Binding) => {
		if (savingBinding !== null) return;
		const scope = currentScopeOf(binding);
		savingBinding = binding.id;
		fork(
			fuselage
				.native_act({
					'sys_envoy_channel.update': [
						{ target: { id: binding.id, revision: binding.revision }, set: { scope } }
					]
				})
				.pipe(
					Effect.flatMap((outcome) =>
						outcome.kind === 'committed'
							? reload().pipe(
									Effect.tap(() =>
										Effect.sync(() => {
											resetDraft(binding);
											toast.success(t('Listening scope saved'));
										})
									)
								)
							: Effect.fail({ message: t('The request failed.') })
					),
					Effect.ensuring(
						Effect.sync(() => {
							savingBinding = null;
						})
					)
				),
			(cause) => toast.error(cause.message)
		);
	};
	const removeBinding = (binding: Binding, channelName: string) => {
		fork(
			confirm_action({
				title: t('Remove channel {name}?').replace('{name}', channelName),
				body: t(
					'This envoy will stop answering on this channel. Other envoys and stored messages stay intact.'
				),
				confirm_label: t('Remove'),
				cancel_label: t('Cancel'),
				destructive: true
			}).pipe(
				Effect.flatMap((confirmed) =>
					confirmed
						? fuselage
								.native_act({
									'sys_envoy_channel.delete': [
										{ target: { id: binding.id, revision: binding.revision } }
									]
								})
								.pipe(
									Effect.flatMap((outcome) =>
										outcome.kind === 'committed'
											? reload()
											: Effect.fail({ message: t('The request failed.') })
									)
								)
						: Effect.void
				)
			),
			(cause) => toast.error(cause.message)
		);
	};
	const deleteEnvoy = (envoy: Envoy) => {
		fork(
			confirm_action({
				title: t('Delete {name}?').replace('{name}', envoy.name),
				body: t('This removes the envoy and detaches it from its channels.'),
				confirm_label: t('Delete'),
				cancel_label: t('Cancel'),
				destructive: true
			}).pipe(
				Effect.flatMap((confirmed) =>
					confirmed
						? fuselage
								.native_act({ 'sys_envoy.delete': [{ target: { id: envoy.id } }] })
								.pipe(
									Effect.flatMap((outcome) =>
										outcome.kind === 'committed'
											? Effect.sync(() => goEnvoy(null)).pipe(Effect.andThen(reload()))
											: Effect.fail({ message: t('The request failed.') })
									)
								)
						: Effect.void
				)
			),
			(cause) => toast.error(cause.message)
		);
	};
	const peerClaimsFor = (binding: Binding) => {
		const peers = peerBindingsOn(binding.integration, binding.id);
		const claimedGroups = new Map<string, string[]>();
		const claimedAllGroupsBy: string[] = [];
		const claimedAllDmsBy: string[] = [];
		for (const peer of peers) {
			if (!peer.active) continue;
			const peerName = envoyNameOf(peer.envoy);
			const peerScope = listeningScopeOf(peer.scope);
			if (peerScope === null || peerScope.dm === undefined || peerScope.dm.mode === 'all') {
				claimedAllDmsBy.push(peerName);
			}
			if (peerScope === null || peerScope.groups === undefined || peerScope.groups.mode === 'all') {
				claimedAllGroupsBy.push(peerName);
			} else if (peerScope.groups.mode === 'selected') {
				for (const g of peerScope.groups.threads ?? []) {
					const existing = claimedGroups.get(g.id);
					if (existing !== undefined) existing.push(peerName);
					else claimedGroups.set(g.id, [peerName]);
				}
			}
		}
		return { claimedGroups, claimedAllGroupsBy, claimedAllDmsBy };
	};

	watch(
		() => configuration?.key,
		() => {
			const request = configuration?.request;
			if (request?.capability === 'envoy.create' && settings.policies.length) {
				openCreate();
			}
		}
	);

	// ── Sessions tab (live conversations filtered by `{ envoy: editing_envoy.id }`) ──
	const sessionsRead = observe(() => {
		const id = editing_envoy?.id;
		return id === undefined || activePanel !== 'sessions'
			? null
			: fuselage.observe(
					{ read: { m: 'conversations', a: [{ scope: 'workspace', envoy: id }] } },
					ConversationsReadAnswer
				);
	});
	const sessionRows = $derived(
		(sessionsRead.current?.rows ?? []).map((c) => ({
			id: c.id,
			title: c.title ?? c.peer ?? t('Conversation'),
			peer: c.peer ?? '—',
			status: c.status,
			updated_at: c.at
		}))
	);
	const openedSessionMeta = $derived(
		openSessionId === null
			? null
			: (sessionsRead.current?.rows.find((c) => c.id === openSessionId) ?? null)
	);
	const sessionTranscript = observe(() =>
		openSessionId === null
			? null
			: fuselage.observe(
					{ read: { m: 'transcript', a: [openSessionId, { tail: 80 }] } },
					TranscriptReadAnswer
				)
	);

	// ── Activity tab (<LogViewer> scoped to `{ envoy: editing_envoy.id }`) ──
	const envoyLogCatalog: Catalog = {
		$envoy_logs: {
			label: ['event'],
			fields: {
				level: { kind: 'enum', values: [...LOG_LEVELS] },
				at: { kind: 'instant' },
				event: { kind: 'text' },
				technical: { kind: 'bool' }
			},
			relations: {}
		}
	};
	const envoyLogOffers = $derived<readonly Offer[]>([
		...fieldOffers(
			'level',
			t('Level'),
			'enum',
			[
				{ op: 'in', opLabel: t('is any of') },
				{ op: 'eq', opLabel: t('is') }
			],
			LOG_LEVELS.map((v) => ({ value: v, label: v.toUpperCase() }))
		),
		...instantRangeOffers(t('Time'), t),
		...fieldOffers('event', t('Event'), 'text', [{ op: 'eq', opLabel: t('is') }]),
		...fieldOffers(
			'technical',
			t('Technical lines'),
			'bool',
			[{ op: 'eq', opLabel: t('is') }],
			[
				{ value: false, label: t('Hidden') },
				{ value: true, label: t('Shown') }
			]
		)
	]);
	const envoyLogView = viewState(() => ctx, {
		key: () => 'envoy-logs',
		model: () => '$envoy_logs',
		catalog: () => envoyLogCatalog,
		offers: () => envoyLogOffers,
		initial_filter: () => ({ technical: { eq: false } }),
		persist: () => false
	});
	let envoySearch = $state('');
	let envoyCommittedSearch = $state('');
	let envoyLive = $state(false);
	const envoyLogQuery = $derived<LogsRead | null>(
		editing_envoy === undefined || activePanel !== 'activity'
			? null
			: {
					...lowerLogWhere(envoyLogView.where),
					envoy: editing_envoy.id,
					...(envoyCommittedSearch === '' ? {} : { text: envoyCommittedSearch }),
					limit: PAGE
				}
	);
	const envoyLogKey = $derived(envoyLogQuery === null ? '' : JSON.stringify(envoyLogQuery));
	type HeldLogs = {
		readonly key: string;
		readonly rows: readonly LogLine[];
		readonly next: string | null;
	};
	let heldLogs = $state.raw<HeldLogs | null>(null);
	let olderLogs = $state.raw<{ readonly key: string; readonly after: string } | null>(null);
	const newestLogs = observe_once(() => {
		const req = envoyLogQuery;
		if (req === null) return null;
		const asked = envoyLogKey;
		return api.logs.list(req).pipe(Effect.map((page) => ({ asked, ...page })));
	});
	const restLogs = observe_once(() => {
		const cursor = olderLogs;
		const req = envoyLogQuery;
		if (cursor === null || req === null || cursor.key !== envoyLogKey) return null;
		return api.logs
			.list({ ...req, after: cursor.after })
			.pipe(Effect.map((page) => ({ asked: cursor.key, ...page })));
	});
	watch(
		() => newestLogs.current,
		(page) => {
			if (page === undefined) return;
			const known = heldLogs?.key === page.asked ? heldLogs : null;
			if (known === null) heldLogs = { key: page.asked, rows: page.rows, next: page.next };
			else {
				const ids = new Set(known.rows.map((r) => r.id));
				const fresh = page.rows.filter((r) => !ids.has(r.id));
				if (fresh.length > 0) heldLogs = { ...known, rows: [...fresh, ...known.rows] };
			}
		}
	);
	watch(
		() => restLogs.current,
		(page) => {
			if (page === undefined || heldLogs?.key !== page.asked) return;
			const ids = new Set(heldLogs.rows.map((r) => r.id));
			heldLogs = {
				...heldLogs,
				rows: [...heldLogs.rows, ...page.rows.filter((r) => !ids.has(r.id))],
				next: page.next
			};
		}
	);
	const envoyLiveLoop = Effect.sleep('5 seconds').pipe(
		Effect.andThen(visible),
		Effect.andThen(
			Effect.suspend(() =>
				envoyLive && envoyLogQuery !== null && !newestLogs.loading
					? Effect.sync(() => fork(newestLogs.refetch()))
					: Effect.void
			)
		),
		Effect.forever
	);
	const shownEnvoyLogs = $derived(heldLogs?.key === envoyLogKey ? heldLogs : null);
	const envoyLogEntries = $derived(
		(shownEnvoyLogs?.rows ?? []).map((row) =>
			logLineToEntry(row, {
				t,
				locale,
				on_conversation:
					editing_envoy === undefined
						? undefined
						: (convId) => goEnvoy(editing_envoy.id, `sessions/${encodeURIComponent(convId)}`),
				pivots: new Set(['level', 'event'])
			})
		)
	);

	// ── Table rows ──
	const envoyRows = $derived(
		settings.envoys.map((envoy) => {
			const bindings = bindingsOf(envoy.id);
			const status = connectionStatusOf(envoy);
			const channelNames = bindings
				.map((b) => instanceOf(b.integration)?.name ?? b.integration)
				.join(', ');
			return {
				id: envoy.id,
				name: envoy.name,
				status_label: status.label,
				status_tone: status.tone,
				audience: t(envoy.audience === 'public' ? 'Public' : 'Private'),
				channels: channelNames || '—',
				policies: envoy.policies.join(', '),
				policy_list: envoy.policies,
				active: envoy.active
			};
		})
	);
	type EnvoyRow = (typeof envoyRows)[number];
</script>

{#snippet healthyPicker(
	options: readonly HealthyOption[],
	radio: ReturnType<typeof create_radio_group>
)}
	{#if options.length === 0}
		<EmptyState
			variant="inset"
			icon="link"
			title={t('No connected channels available')}
			hint={t(
				'Connect a workspace channel first under Connections → Channels before binding an envoy.'
			)}
		>
			<Button
				variant="outline"
				onclick={() => {
					modal = null;
					on_navigate?.('/workspace/connection/channels');
				}}
			>
				{t('Go to Channels')}
			</Button>
		</EmptyState>
	{:else}
		<Grid
			minimum="compact"
			gap="sm"
			{...radio.root_attrs()}
			aria-label={t('Choose a connected channel')}
			data-envoy-channel-grid
		>
			{#each options as option (option.id)}
				{@const active = radio.value === option.id}
				<button
					{...radio.item_attrs(option.id)}
					{@attach radio.item(option.id)}
					data-channel-card={option.id}
					class="flex min-w-0 items-start gap-3 rounded-control border px-3 py-2.5 text-left transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50 {active
						? 'border-ring bg-surface-active ring-1 ring-inset ring-ring'
						: 'border-border-control bg-surface-subtle hover:bg-surface-hover'}"
				>
					<span
						class="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background"
					>
						<Icon name={option.icon} class="size-4" />
					</span>
					<span class="min-w-0 flex-1">
						<span class="flex items-center justify-between gap-2">
							<span class="truncate text-sm font-medium text-foreground">{option.label}</span>
							{#if active}
								<Icon name="lucide:check" class="size-4 shrink-0 text-foreground" />
							{/if}
						</span>
						{#if option.description !== ''}
							<span class="line-clamp-2 text-meta">{option.description}</span>
						{/if}
					</span>
				</button>
			{/each}
		</Grid>
	{/if}
{/snippet}

{#snippet statusCell({ row }: { row: EnvoyRow; value: unknown })}
	<span
		class="inline-flex items-center rounded-full border px-2 py-0.5 text-tiny font-medium {statusClass(
			row.status_tone
		)}"
		data-envoy-status={row.status_tone}
	>
		{row.status_label}
	</span>
{/snippet}

{#snippet envoyPoliciesCell({ row }: { row: EnvoyRow; value: unknown })}
	{#if row.policy_list.length === 0}
		<span class="text-muted-foreground">—</span>
	{:else if on_inspect_policy !== undefined}
		<div class="flex flex-wrap gap-1">
			{#each row.policy_list as policy (policy)}
				<button
					type="button"
					data-policy-chip={policy}
					onclick={(event) => {
						event.stopPropagation();
						on_inspect_policy(policy);
					}}
					class="inline-flex items-center rounded-badge border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-micro text-foreground transition-colors hover:border-border-active hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
				>
					{policy}
				</button>
			{/each}
		</div>
	{:else}
		{row.policies}
	{/if}
{/snippet}

{#snippet sessionWhen({ value }: { row: object; value: unknown })}
	<time class="tabular-nums">{typeof value === 'string' ? date_time(value, locale) : '—'}</time>
{/snippet}

<div
	class="flex h-full min-h-0 flex-1 flex-col gap-3"
	data-envoys-view
	{@attach attach(() => envoyLiveLoop)}
>
	{#if offers.error !== undefined}
		<p class="text-sm text-destructive" role="alert">{t(offers.error.message)}</p>
	{/if}
	{#if !settings.policies.length}
		<p class="text-sm text-muted-foreground" role="status">{t(envoyPolicyHint)}</p>
	{/if}

	<div class="contents" {@attach tourAnchor('envoys', '[data-new-envoy]')}>
		<Table
			{ctx}
			of={envoyRows}
			key="envoys"
			chrome="integrated"
			on_open={(row) => goEnvoy(row.id)}
			toolbar={{
				title: t('Envoys'),
				description: t('External and internal agents bound to connected workspace channels.'),
				...(settings.policies.length > 0 ? { new: openCreate } : {})
			}}
			columns={[
				{ field: 'name', label: t('Name') },
				{ field: 'status_label', label: t('Connection status'), cell: statusCell },
				{ field: 'audience', label: t('Audience') },
				{ field: 'channels', label: t('Channels') },
				{ field: 'policies', label: t('Policies'), cell: envoyPoliciesCell },
				{ field: 'active', label: t('Active') }
			]}
		>
			{#snippet empty()}
				<EmptyState
					variant="inset"
					icon="link"
					title={t('No envoys yet')}
					hint={healthyChannels.length === 0
						? t(
								'Connect a workspace channel under Channels first, then create an envoy to answer on it.'
							)
						: t('Create an envoy and attach a connected workspace channel.')}
				>
					{#if healthyChannels.length === 0}
						<Button
							variant="outline"
							onclick={() => on_navigate?.('/workspace/connection/channels')}
						>
							{t('Go to Channels')}
						</Button>
					{:else if settings.policies.length > 0}
						<Button onclick={openCreate} data-new-envoy>
							<Icon name="lucide:plus" class="size-4" />{t('New envoy')}
						</Button>
					{/if}
				</EmptyState>
			{/snippet}
		</Table>
	</div>
</div>

<!-- Create Envoy Sheet (atomic sys_envoy.create + sys_envoy_channel.create, healthy channel required) -->
<Sheet
	open={modal?.kind === 'create'}
	on_open_change={(next) => {
		if (!next && modal?.kind === 'create') modal = null;
	}}
	title={t('New envoy')}
	memory="settings-new-envoy"
>
	{#if modal?.kind === 'create'}
		{@const newEnvoyId = modal.envoyId}
		<div class="flex min-h-0 flex-1 flex-col gap-4" data-envoy-create>
			<Stack gap="sm">
				<span class="text-label">{t('Connected channel')}</span>
				{@render healthyPicker(createChannelOptions, createChannelRadio)}
			</Stack>
			{#if createChannelId !== undefined}
				<Form
					{ctx}
					of="sys_envoy"
					mode="create"
					create_id={newEnvoyId}
					values={{ triage: settings.has_system1 }}
					writes={() => [
						fuselage.create.sys_envoy_channel([{ envoy: newEnvoyId, integration: createChannelId }])
					]}
					submit={t('Create envoy')}
					validate={({ policies }) =>
						Array.isArray(policies) && policies.length > 0
							? []
							: [{ field: 'policies', message: t('An envoy with no policy answers nobody.') }]}
					on_outcome={(outcome) => {
						if (outcome.kind !== 'committed') return;
						modal = null;
						fork(reload());
						goEnvoy(newEnvoyId);
					}}
				>
					<Stack gap="md">
						<EnvoyFields
							{ctx}
							policies={settings.policies}
							has_system1={settings.has_system1}
							{on_inspect_policy}
							{t}
						/>
					</Stack>
				</Form>
			{:else}
				<div class="flex justify-end border-t border-border pt-3">
					<Button disabled>{t('Create envoy')}</Button>
				</div>
			{/if}
		</div>
	{/if}
</Sheet>

<!-- Attach Healthy Channel Sheet -->
{#snippet attachFooter()}
	{#if modal?.kind === 'attach' && attachChannelOptions.length > 0}
		{@const targetEnvoy = modal.envoy}
		<div class="ml-auto flex items-center gap-2">
			<Button variant="ghost" onclick={() => (modal = null)}>{t('Cancel')}</Button>
			<Button
				disabled={attachChannelId === undefined || attaching}
				onclick={() => commitAttach(targetEnvoy, attachChannelId)}
			>
				{t('Attach channel')}
			</Button>
		</div>
	{/if}
{/snippet}

<Sheet
	open={modal?.kind === 'attach'}
	on_open_change={(next) => {
		if (!next && modal?.kind === 'attach') modal = null;
	}}
	title={modal?.kind === 'attach'
		? `${modal.envoy.name} · ${t('Attach channel')}`
		: t('Attach channel')}
	memory="settings-envoy-channel"
	footer={modal?.kind === 'attach' && attachChannelOptions.length > 0 ? attachFooter : undefined}
>
	{#if modal?.kind === 'attach'}
		<Stack gap="md">
			<p class="text-meta">
				{t('Pick a connected workspace channel for this envoy to answer on.')}
			</p>
			{@render healthyPicker(attachChannelOptions, attachChannelRadio)}
		</Stack>
	{/if}
</Sheet>

<!-- Level-1 Envoy Representation Sheet + Level-2 Session Transcript Tunnel -->
<Sheet
	open={editing_envoy !== undefined}
	on_open_change={(next) => {
		if (!next && editing_envoy !== undefined) goEnvoy(null);
	}}
	title={editing_envoy?.name ?? t('Envoy')}
	memory="settings-envoy-edit"
>
	{#if editing_envoy !== undefined}
		{@const envoy = editing_envoy}
		{#if openSessionId !== null}
			<!-- Level-2 Tunneled Read-Only Session Transcript -->
			<div class="flex h-full min-h-0 flex-1 flex-col gap-3" data-envoy-session={openSessionId}>
				<div class="flex items-center justify-between gap-2 border-b border-border pb-2">
					<Button
						variant="ghost"
						class="-ml-2 h-8 px-2 text-xs"
						onclick={() => goEnvoy(envoy.id, 'sessions')}
					>
						<Icon name="lucide:arrow-left" class="size-3.5" />
						{t('Back')}: {envoy.name}
					</Button>
					{#if openedSessionMeta !== null}
						<Inline gap="xs" align="center" class="min-w-0 flex-1 justify-end">
							<span class="truncate text-xs font-medium text-foreground">
								{openedSessionMeta.title ?? openedSessionMeta.peer ?? openSessionId}
							</span>
							<Badge variant="outline">{openedSessionMeta.status}</Badge>
						</Inline>
					{/if}
				</div>
				<ReadonlyTranscript
					{ctx}
					rows={sessionTranscript.current?.rows ?? []}
					loading={sessionTranscript.current === undefined && sessionTranscript.error === undefined}
					error={sessionTranscript.error?.message ?? null}
					{t}
				/>
			</div>
		{:else}
			{#snippet overviewTab()}
				<div class="flex min-h-0 flex-1 flex-col">
					<Form
						{ctx}
						of="sys_envoy"
						mode="update"
						id={envoy.id}
						submit={t('Save')}
						on_outcome={() => {
							fork(reload());
						}}
					>
						{#snippet children()}
							<EnvoyFields
								{ctx}
								policies={settings.policies}
								has_system1={settings.has_system1}
								{on_inspect_policy}
								{t}
								active
							/>
						{/snippet}
						{#snippet actions()}
							<Button
								type="button"
								variant="ghost"
								class="mr-auto text-destructive"
								onclick={() => deleteEnvoy(envoy)}
							>
								{t('Delete envoy')}
							</Button>
						{/snippet}
					</Form>
				</div>
			{/snippet}

			{#snippet channelsTab()}
				<Stack gap="md" class="pb-4" data-envoy-channels-tab>
					<div class="flex flex-wrap items-center justify-between gap-3">
						<p class="text-meta">
							{t('Channels this envoy answers on, and which DMs or groups it listens to on each.')}
						</p>
						<Button variant="outline" onclick={() => openAttach(envoy)} data-add-envoy-channel>
							<Icon name="lucide:plus" class="size-4" />{t('Attach channel')}
						</Button>
					</div>

					{#if editing_bindings.length === 0}
						<EmptyState
							variant="inset"
							icon="link"
							title={t('No channels bound')}
							hint={t('Attach a connected workspace channel for this envoy to answer on.')}
						>
							<Button onclick={() => openAttach(envoy)}>{t('Attach channel')}</Button>
						</EmptyState>
					{:else}
						<Stack gap="md">
							{#each editing_bindings as binding (binding.id)}
								{@const channel = instanceOf(binding.integration)}
								{@const offer = channel === undefined ? undefined : offerOf(channel.integration)}
								{@const driver =
									offer?.driver ??
									defOf(channel?.integration ?? '')?.driver ??
									channel?.integration ??
									'chat'}
								{@const connected = channel?.active === true && channel.state === 'connected'}
								{@const peers = peerNamesOn(binding.integration, envoy.id)}
								{@const claims = peerClaimsFor(binding)}
								{@const draftScope = currentScopeOf(binding)}
								{@const dirty = isDraftDirty(binding)}
								<div
									class="flex flex-col gap-4 rounded-control border border-border bg-card p-4"
									data-envoy-binding={binding.id}
								>
									<div
										class="flex flex-wrap items-start justify-between gap-3 border-b border-border/70 pb-3"
									>
										<Inline gap="sm" align="center" class="min-w-0 flex-1">
											<span
												class="grid size-8 shrink-0 place-items-center rounded-control border border-border bg-background"
											>
												<Icon
													name={offer?.providers[0]?.icon ?? driverIcon(driver)}
													class="size-4"
												/>
											</span>
											<div class="min-w-0">
												<div class="flex flex-wrap items-center gap-2">
													<p class="truncate text-sm font-medium text-foreground">
														{channel?.name ?? binding.integration}
													</p>
													<Badge variant="outline">{driverLabel(driver, t)}</Badge>
													<Badge variant="outline">
														{connected ? t('Connected') : t(channel?.state ?? 'unpaired')}
													</Badge>
												</div>
												{#if connected && channel?.status?.account}
													<p class="truncate text-meta">{channel.status.account}</p>
												{/if}
												{#if peers.length > 0}
													<p class="text-xs text-muted-foreground">
														{t('Shared with {names}').replace('{names}', peers.join(', '))}
													</p>
												{/if}
											</div>
										</Inline>
										<Cluster gap="xs">
											{#if channel !== undefined}
												<Button
													variant="outline"
													onclick={() =>
														on_navigate?.(
															`/workspace/connection/channels/${encodeURIComponent(channel.id)}`
														)}
												>
													{t('Open channel')}
												</Button>
											{/if}
											<Button
												variant="ghost"
												class="text-destructive"
												onclick={() => removeBinding(binding, channel?.name ?? binding.integration)}
											>
												{t('Remove')}
											</Button>
										</Cluster>
									</div>

									<ListeningScopeEditor
										{driver}
										instance={binding.integration}
										client={api.integration(binding.integration)}
										value={draftScope}
										on_change={(next) => setDraftScope(binding, next)}
										teams={settings.teams}
										members={memberChoices}
										audience={envoy.audience}
										claimed_groups={claims.claimedGroups}
										claimed_all_groups_by={claims.claimedAllGroupsBy}
										claimed_all_dms_by={claims.claimedAllDmsBy}
										disabled={savingBinding === binding.id}
										{t}
									/>

									<Cluster gap="sm" justify="end" class="border-t border-border/70 pt-3">
										{#if dirty}
											<Button
												variant="ghost"
												disabled={savingBinding === binding.id}
												onclick={() => resetDraft(binding)}
											>
												{t('Reset')}
											</Button>
										{/if}
										<Button
											disabled={!dirty || savingBinding === binding.id}
											onclick={() => saveBindingScope(binding)}
											data-save-binding-scope
										>
											{savingBinding === binding.id ? t('Saving…') : t('Save scope')}
										</Button>
									</Cluster>
								</div>
							{/each}
						</Stack>
					{/if}
				</Stack>
			{/snippet}

			{#snippet sessionsTab()}
				<div class="flex h-[28rem] max-h-[65dvh] min-h-0 flex-col" data-envoy-sessions>
					<Table
						{ctx}
						of={sessionRows}
						key={`envoy-sessions-${envoy.id}`}
						on_open={(row) => goEnvoy(envoy.id, `sessions/${encodeURIComponent(row.id)}`)}
						toolbar={{ title: t('Sessions') }}
						columns={[
							{ field: 'title', label: t('Session') },
							{ field: 'peer', label: t('Peer') },
							{ field: 'status', label: t('Status') },
							{ field: 'updated_at', label: t('Updated'), cell: sessionWhen }
						]}
					>
						{#snippet empty()}
							<EmptyState
								variant="inset"
								icon="inbox"
								title={t('No sessions yet')}
								hint={t('Conversations this envoy participates in appear here.')}
							/>
						{/snippet}
					</Table>
				</div>
			{/snippet}

			{#snippet activityTab()}
				<div class="flex h-[28rem] max-h-[65dvh] min-h-0 flex-col" data-envoy-activity>
					<LogViewer
						{ctx}
						rows={envoyLogEntries}
						columns={[{ key: 'event', label: t('Event'), width: '9.5rem', hide_narrow: true }]}
						filter={{
							view: envoyLogView,
							catalog: envoyLogCatalog,
							model: '$envoy_logs',
							capabilities: BACKEND_FILTER_CAPABILITIES,
							local: false
						}}
						bind:query={envoySearch}
						on_search={(q) => {
							envoyCommittedSearch = q;
						}}
						bind:live={envoyLive}
						on_refresh={() => {
							olderLogs = null;
							fork(newestLogs.refetch());
						}}
						loading={newestLogs.loading && shownEnvoyLogs === null}
						has_more={shownEnvoyLogs !== null && shownEnvoyLogs.next !== null}
						loading_more={restLogs.loading}
						on_load_more={() => {
							if (shownEnvoyLogs?.next)
								olderLogs = { key: envoyLogKey, after: shownEnvoyLogs.next };
						}}
						histogram={false}
						on_pivot={(pivot) => applyPivotFilter(envoyLogView, pivot)}
						error={newestLogs.error?.message ?? null}
						export_name={`envoy-${envoy.id}`}
						class="min-h-0 flex-1"
					>
						{#snippet empty()}
							<EmptyState
								variant="inset"
								icon="history"
								title={t('No activity yet')}
								hint={t('Events and replies recorded for this envoy appear here.')}
							/>
						{/snippet}
					</LogViewer>
				</div>
			{/snippet}

			<div class="flex min-h-0 flex-1 flex-col" data-envoy-settings={envoy.id}>
				<Tabs
					orientation="horizontal"
					value={activePanel}
					on_value_change={(next) => {
						if (
							next === 'overview' ||
							next === 'channels' ||
							next === 'sessions' ||
							next === 'activity'
						)
							goEnvoy(envoy.id, next);
					}}
					tabs={[
						{
							name: 'overview',
							title: t('Overview'),
							icon: 'lucide:sliders-horizontal',
							body: overviewTab,
							keep_alive: true
						},
						{
							name: 'channels',
							title: t('Channels'),
							icon: 'lucide:messages-square',
							body: channelsTab,
							keep_alive: true
						},
						{
							name: 'sessions',
							title: t('Sessions'),
							icon: 'lucide:message-circle',
							body: sessionsTab
						},
						{ name: 'activity', title: t('Activity'), icon: 'lucide:activity', body: activityTab }
					]}
				/>
			</div>
		{/if}
	{/if}
</Sheet>
