<!--
	Settings → Organization → Assistant (`/workspace/organization/assistant`):
	1. Visual monthly spend bar + inline "Alert admins at [80%]" toggle & threshold synced with
	   `sys_config 'alerts'` (`api.alerts()` / `api.save_alerts()`).
	2. Footgun-free explicit limit mode controls (`Unlimited | Monthly cap`, plus explicit `Paused`
	   for workspace AI & record translation where `Auto-translate: Paused` -> `translation = 0`);
	   confirmation dialog when pausing workspace AI listing what stops.
	3. Interactive 3-line Budget Precedence Summary with clickable policy chips -> Policy Inspector.
	4. System 1 & System 2 pickers + collapsible model allowlist (no 3rd `strong` picker).
	5. Unified Triaging card directly below System 1: active System 1 model (or unbound warning via
	   `has_system1`), In-app Norbius burst batching (`AgentSettings.triage`), and live status links to
	   Envoys with Smart triage and Channels with filtering.
	6. System agents, Personal MCP (`AgentSettings.personal_mcp`), Auto-translate (when declared),
	   and quiet link to Workspace memory.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { create_switch, watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		Checkbox,
		Combobox,
		confirm_action,
		Icon,
		Input,
		SegmentedControl,
		Spinner,
		SteadyLabel,
		TableSkeleton,
		toast
	} from '@norbital-ai/ui';
	import { Cluster, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { AiModel } from '@norbital-ai/host-api';
	import type { Json } from '../../decl/values.ts';
	import { DEFAULT_WORKSPACE_ALERTS, type WorkspaceAlerts } from '../../protocol/shell-schemas.ts';
	import type { ShellManifest } from '../nav.ts';
	import type { ShellApi } from '../api-types.ts';
	import type { Settings } from './data.ts';
	import { usd } from '../i18n.ts';
	import { workspaceConnection } from '../integration/setup.ts';

	type WorkspaceLimitMode = 'unlimited' | 'cap' | 'paused';
	type CapMode = 'unlimited' | 'cap';

	let {
		api,
		t,
		locale,
		settings,
		manifest_workspace,
		on_op,
		on_navigate,
		on_inspect_policy
	}: {
		api: Pick<ShellApi, 'agent' | 'alerts' | 'save_alerts'>;
		t: (key: string) => string;
		locale: string;
		settings: Pick<Settings, 'has_system1' | 'envoys' | 'instances' | 'integrations'>;
		manifest_workspace?: ShellManifest['workspace'] | undefined;
		on_op: (
			name: string,
			input: { [key: string]: Json | undefined }
		) => Effect.Effect<Json | undefined>;
		on_navigate: (href: string) => void;
		on_inspect_policy: (name: string) => void;
	} = $props();

	const modelsRead = observe_once(() => api.agent.models());
	const alertsRead = observe_once(() => api.alerts());

	type AssistantDraft = {
		monthlyMode: WorkspaceLimitMode;
		monthlyCap: string;
		memberMode: CapMode;
		memberCap: string;
		translationMode: WorkspaceLimitMode;
		translationCap: string;
		policies: Record<string, string>;
		models: string[];
		system1: string | null;
		system2: string | null;
		triage: boolean;
		personal_mcp: boolean;
		system: {
			automations: boolean;
			monthlyMode: CapMode;
			monthlyCap: string;
			taskMode: CapMode;
			taskCap: string;
		};
	};

	const modeOfNullable = (v: number | null): WorkspaceLimitMode =>
		v === null ? 'unlimited' : v === 0 ? 'paused' : 'cap';
	const capModeOfNullable = (v: number | null): CapMode => (v === null ? 'unlimited' : 'cap');
	const defaultTriage = $derived(manifest_workspace?.agent?.triage !== false);

	let draft = $state<AssistantDraft | null>(null);
	let savedWasPaused = $state(false);
	let alertEnabled = $state(true);
	let alertPct = $state('80');
	let alertTouched = $state(false);
	let saving = $state(false);
	let localError = $state<string | null>(null);

	const adminData = $derived(modelsRead.current?.admin ?? null);
	const catalog = $derived<readonly AiModel[]>(adminData?.catalog ?? []);
	const deciders = $derived(adminData?.deciders ?? { models: [], default: '' });
	const policyNames = $derived<readonly string[]>(adminData?.policies ?? []);
	const spentNow = $derived(adminData?.spent ?? 0);
	const translationSpent = $derived(adminData?.translation_spent ?? null);

	watch(
		() => adminData,
		(admin) => {
			if (admin === null) return;
			const s = admin.settings;
			savedWasPaused = s.monthly === 0;
			draft = {
				monthlyMode: modeOfNullable(s.monthly),
				monthlyCap: s.monthly !== null && s.monthly > 0 ? String(s.monthly) : '100',
				memberMode: capModeOfNullable(s.member),
				memberCap: s.member !== null ? String(s.member) : '20',
				translationMode: modeOfNullable(s.translation),
				translationCap: s.translation !== null && s.translation > 0 ? String(s.translation) : '5',
				policies: Object.fromEntries(
					admin.policies.map((p) => [p, s.policies[p]?.toString() ?? ''])
				),
				models: [...s.models],
				system1: s.system1,
				system2: s.system2,
				triage: s.triage ?? defaultTriage,
				personal_mcp: s.personal_mcp ?? false,
				system: {
					automations: s.system.automations,
					monthlyMode: capModeOfNullable(s.system.monthly),
					monthlyCap: s.system.monthly !== null ? String(s.system.monthly) : '10',
					taskMode: capModeOfNullable(s.system.task),
					taskCap: s.system.task !== null ? String(s.system.task) : '1'
				}
			};
		}
	);

	watch(
		() => alertsRead.current?.settings,
		(loaded) => {
			if (loaded === undefined || alertTouched) return;
			alertEnabled = loaded.ai_spend_threshold_pct !== null;
			alertPct = String(loaded.ai_spend_threshold_pct ?? 80);
		}
	);

	const modelOptions = (models: readonly AiModel[]) =>
		models.map((model) => ({
			value: model.id,
			label: model.label,
			keywords: model.id,
			...(model.provider === undefined ? {} : { group: model.provider }),
			...(model.price === undefined
				? {}
				: {
						suffix: `${usd(model.price.input, 4)} / ${usd(model.price.output, 4)} ${t('per M tokens')}`
					})
		}));
	const labelOf = (models: readonly AiModel[], id: string) =>
		models.find((model) => model.id === id)?.label ?? id;

	const parseCap = (raw: string): number => {
		const n = Number(raw);
		return Number.isFinite(n) && n > 0 ? n : 0;
	};
	const resolvedMonthly = $derived(
		draft === null
			? null
			: draft.monthlyMode === 'unlimited'
				? null
				: draft.monthlyMode === 'paused'
					? 0
					: parseCap(draft.monthlyCap)
	);
	const resolvedMember = $derived(
		draft === null ? null : draft.memberMode === 'unlimited' ? null : parseCap(draft.memberCap)
	);
	const spendPct = $derived(
		resolvedMonthly !== null && resolvedMonthly > 0
			? Math.min(100, Math.round((spentNow / resolvedMonthly) * 100))
			: null
	);

	const nextMonthFormatter = $derived(
		new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', timeZone: 'UTC' })
	);
	const resetDateLabel = $derived.by(() => {
		const now = new Date();
		const nextFirst = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
		return nextMonthFormatter.format(nextFirst);
	});

	// Triaging status counts across Envoys and Channels
	const totalEnvoys = $derived(settings.envoys.length);
	const activeTriageEnvoys = $derived(
		settings.envoys.filter((envoy) => envoy.active && envoy.triage).length
	);
	const workspaceChannels = $derived(
		settings.instances.filter(
			(instance) =>
				workspaceConnection(instance) &&
				settings.integrations.find((def) => def.name === instance.integration)?.conversation ===
					true
		)
	);
	const totalChannels = $derived(workspaceChannels.length);
	const configuredFilterChannels = $derived(
		workspaceChannels.filter((channel) => channel.classifier?.enabled === true).length
	);
	const activeSystem1Label = $derived.by(() => {
		if (!settings.has_system1 && deciders.models.length === 0 && deciders.default === '')
			return null;
		const id = draft?.system1 ?? (deciders.default || null);
		if (id === null) return null;
		return labelOf(deciders.models, id);
	});

	const triageSwitch = create_switch({
		checked: () => draft?.triage === true,
		disabled: () => !settings.has_system1 && deciders.models.length === 0,
		on_change: (next) => {
			if (draft !== null) draft.triage = next;
		}
	});
	const personalMcpSwitch = create_switch({
		checked: () => draft?.personal_mcp === true,
		on_change: (next) => {
			if (draft !== null) draft.personal_mcp = next;
		}
	});

	const customPolicyEntries = $derived(
		draft === null
			? []
			: Object.entries(draft.policies)
					.filter(([, value]) => value.trim() !== '')
					.map(([policy, value]) => ({ policy, value: Math.max(0, Number(value)) }))
	);

	const saveAssistant = Effect.fn('AssistantSettings.save')(function* () {
		if (draft === null || saving) return;
		const a = draft;
		localError = null;

		if (a.monthlyMode === 'cap' && parseCap(a.monthlyCap) <= 0) {
			localError = t('Enter a positive monthly workspace cap, or choose Paused.');
			return;
		}
		if (a.memberMode === 'cap' && parseCap(a.memberCap) <= 0) {
			localError = t('Enter a positive per-member monthly cap, or choose Unlimited.');
			return;
		}
		if (
			translationSpent !== null &&
			a.translationMode === 'cap' &&
			parseCap(a.translationCap) <= 0
		) {
			localError = t('Enter a positive translation cap, or choose Paused.');
			return;
		}
		if (alertEnabled) {
			const pct = Math.trunc(Number(alertPct));
			if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
				localError = t('Alert threshold must be a whole percentage between 1 and 100.');
				return;
			}
		}

		// Confirm when transitioning workspace AI into Paused
		if (a.monthlyMode === 'paused' && !savedWasPaused) {
			const confirmed = yield* confirm_action({
				title: t('Pause all workspace AI?'),
				body: t(
					'Setting workspace AI to Paused immediately stops Norbius chat, smart message triage, AI table filters, automatic record translation, and semantic embeddings until resumed.'
				),
				confirm_label: t('Pause workspace AI'),
				cancel_label: t('Cancel'),
				destructive: true
			});
			if (!confirmed) return;
		}

		saving = true;
		try {
			const monthly =
				a.monthlyMode === 'unlimited'
					? null
					: a.monthlyMode === 'paused'
						? 0
						: parseCap(a.monthlyCap);
			const member = a.memberMode === 'unlimited' ? null : parseCap(a.memberCap);
			const translation =
				a.translationMode === 'unlimited'
					? null
					: a.translationMode === 'paused'
						? 0
						: parseCap(a.translationCap);
			const policies = Object.fromEntries(
				Object.entries(a.policies).flatMap(([p, v]) => {
					if (v.trim() === '') return [];
					const cap = Math.max(0, Number(v));
					return Number.isFinite(cap) ? [[p, cap]] : [];
				})
			);
			const res = yield* on_op('set_agent', {
				monthly,
				member,
				translation,
				policies,
				models: a.models,
				system1: a.system1,
				system2: a.system2,
				triage: a.triage,
				personal_mcp: a.personal_mcp,
				system: {
					automations: a.system.automations,
					monthly: a.system.monthlyMode === 'unlimited' ? null : parseCap(a.system.monthlyCap),
					task: a.system.taskMode === 'unlimited' ? null : parseCap(a.system.taskCap)
				}
			});
			if (res === undefined) return;

			if (alertTouched && alertsRead.current !== undefined) {
				const baseAlerts: WorkspaceAlerts = alertsRead.current.settings ?? DEFAULT_WORKSPACE_ALERTS;
				const nextThreshold = alertEnabled ? Math.trunc(Number(alertPct)) : null;
				if (nextThreshold !== baseAlerts.ai_spend_threshold_pct) {
					const alertRes = yield* Effect.result(
						api.save_alerts({
							...baseAlerts,
							ai_spend_threshold_pct: nextThreshold
						})
					);
					if (alertRes._tag === 'Failure') {
						localError = alertRes.failure.message;
						return;
					}
					yield* alertsRead.refetch();
				}
				alertTouched = false;
			}

			yield* modelsRead.refetch();
			toast.success(t('Assistant settings saved.'));
		} finally {
			saving = false;
		}
	});
</script>

{#if draft === null}
	{#if modelsRead.error !== undefined}
		<p role="alert" class="text-sm text-destructive">{modelsRead.error.message}</p>
	{:else}
		<TableSkeleton />
	{/if}
{:else}
	{@const a = draft}
	<form
		class="flex h-full min-h-0 flex-1 flex-col gap-3"
		data-assistant-settings
		onsubmit={(event) => {
			event.preventDefault();
			fork(saveAssistant());
		}}
	>
		<Scroll name="assistant-settings" size="fill">
			<div class="flex w-full flex-col gap-5 pb-4 text-xs">
				{#if localError !== null}
					<p role="alert" class="text-xs text-destructive">{localError}</p>
				{/if}

				<!-- Top Monthly Spend Bar + Inline Budget Alert -->
				<section class="flex flex-col gap-2.5" data-assistant-spend-bar>
					<div class="flex flex-wrap items-baseline justify-between gap-2">
						<div class="flex flex-wrap items-baseline gap-2">
							<span class="text-overline">{t('Monthly AI spend')}</span>
							<span
								class="font-mono text-sm font-medium text-foreground tabular-nums"
								data-assistant-spent
							>
								{usd(spentNow)}
							</span>
							{#if resolvedMonthly !== null && resolvedMonthly > 0}
								<span class="text-xs text-muted-foreground tabular-nums">
									/ {usd(resolvedMonthly)} ({spendPct}%)
								</span>
							{:else if resolvedMonthly === 0}
								<Badge variant="outline" class="text-micro">{t('Paused')}</Badge>
							{:else}
								<span class="text-xs text-muted-foreground">{t('Unlimited')}</span>
							{/if}
						</div>
						<span class="text-meta tabular-nums">
							{t('Resets {date} UTC').replace('{date}', resetDateLabel)}
						</span>
					</div>

					{#if spendPct !== null}
						<div class="h-1.5 w-full overflow-hidden rounded-full bg-muted">
							<div
								class={[
									'h-full rounded-full transition-colors',
									spendPct >= 95
										? 'bg-destructive'
										: spendPct >= Number(alertPct)
											? 'bg-warning'
											: 'bg-brand'
								]}
								style="width: {spendPct}%"
							></div>
						</div>
					{/if}

					<!-- Inline AI budget alert synced with sys_config 'alerts' -->
					{#if alertsRead.current !== undefined}
						<div
							class="flex flex-wrap items-center gap-2 pt-0.5 text-xs"
							data-assistant-inline-alert
						>
							<label class="inline-flex items-center gap-2 text-foreground">
								<Checkbox
									checked={alertEnabled}
									on_checked_change={(checked) => {
										alertTouched = true;
										alertEnabled = checked === true;
									}}
								/>
								<span>{t('Alert admins at')}</span>
							</label>
							<div class="inline-flex items-center gap-1">
								<Input
									class="h-7 w-16 text-right font-mono text-xs tabular-nums"
									type="number"
									min="1"
									max="100"
									step="1"
									aria-label={t('Alert threshold (%)')}
									disabled={!alertEnabled}
									value={alertPct}
									oninput={(event: Event & { currentTarget: HTMLInputElement }) => {
										alertTouched = true;
										alertPct = event.currentTarget.value;
									}}
									data-assistant-alert-pct
								/>
								<span class="text-muted-foreground">%</span>
							</div>
							{#if resolvedMonthly === null || resolvedMonthly <= 0}
								<span class="text-meta">{t('Applies once a workspace monthly cap is set.')}</span>
							{/if}
						</div>
					{/if}
				</section>

				<!-- Footgun-free Spending Limits -->
				<section class="flex flex-col gap-3.5 border-t border-border/60 pt-4">
					<div class="flex flex-col gap-0.5">
						<p class="text-overline">{t('Spending limits')}</p>
						<p class="text-meta">
							{t(
								'Changes apply to the next message. Use Paused to stop AI cleanly instead of typing zero.'
							)}
						</p>
					</div>

					<!-- Workspace AI ceiling -->
					<div class="flex flex-col gap-2" data-assistant-monthly-group>
						<div class="flex flex-wrap items-center justify-between gap-2">
							<span class="font-medium text-foreground">{t('Workspace monthly limit')}</span>
							<div class="flex flex-wrap items-center gap-2">
								{#if a.monthlyMode === 'cap'}
									<label class="inline-flex items-center gap-1.5 text-xs">
										<span class="text-muted-foreground">USD</span>
										<Input
											class="h-8 w-24 text-right font-mono tabular-nums"
											type="number"
											min="0.01"
											step="0.01"
											aria-label={t('Monthly limit (USD)')}
											value={a.monthlyCap}
											oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
												(a.monthlyCap = event.currentTarget.value)}
											data-assistant-monthly
										/>
									</label>
								{/if}
								<SegmentedControl
									label={`${t('Workspace monthly limit')} — ${t('Mode')}`}
									value={a.monthlyMode}
									on_change={(next) => {
										if (next === 'unlimited' || next === 'cap' || next === 'paused') {
											a.monthlyMode = next;
										}
									}}
									options={[
										{ value: 'unlimited', label: t('Unlimited') },
										{ value: 'cap', label: t('Monthly cap') },
										{ value: 'paused', label: t('Paused') }
									]}
								/>
							</div>
						</div>
						{#if a.monthlyMode === 'paused'}
							<div
								role="status"
								class="flex items-start gap-2 rounded-control border border-tone-warning-border bg-tone-warning-bg px-3 py-2 text-xs text-tone-warning-text"
							>
								<Icon name="lucide:pause-circle" class="mt-0.5 size-3.5 shrink-0" />
								<span>
									{t(
										'Workspace AI will pause on save: Norbius chat, smart triage, AI filters, auto-translation, and embeddings stop until resumed.'
									)}
								</span>
							</div>
						{/if}
					</div>

					<!-- Default per-member limit -->
					<div class="flex flex-col gap-2" data-assistant-member-group>
						<div class="flex flex-wrap items-center justify-between gap-2">
							<span class="font-medium text-foreground">{t('Default limit per member')}</span>
							<div class="flex flex-wrap items-center gap-2">
								{#if a.memberMode === 'cap'}
									<label class="inline-flex items-center gap-1.5 text-xs">
										<span class="text-muted-foreground">USD</span>
										<Input
											class="h-8 w-24 text-right font-mono tabular-nums"
											type="number"
											min="0.01"
											step="0.01"
											aria-label={t('Monthly limit per member (USD)')}
											value={a.memberCap}
											oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
												(a.memberCap = event.currentTarget.value)}
											data-assistant-member
										/>
									</label>
								{/if}
								<SegmentedControl
									label={`${t('Default limit per member')} — ${t('Mode')}`}
									value={a.memberMode}
									on_change={(next) => {
										if (next === 'unlimited' || next === 'cap') a.memberMode = next;
									}}
									options={[
										{ value: 'unlimited', label: t('Unlimited') },
										{ value: 'cap', label: t('Monthly cap') }
									]}
								/>
							</div>
						</div>
					</div>

					<!-- Record auto-translation (only when workspace declares translate: true) -->
					{#if translationSpent !== null}
						<div class="flex flex-col gap-2" data-assistant-translation-group>
							<div class="flex flex-wrap items-center justify-between gap-2">
								<div class="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
									<span class="font-medium text-foreground">
										{t('Auto-translate marked records')}
									</span>
									<span class="text-meta tabular-nums" data-translation-spent>
										{t('Spent this month')}: {usd(translationSpent)}
									</span>
								</div>
								<div class="flex flex-wrap items-center gap-2">
									{#if a.translationMode === 'cap'}
										<label class="inline-flex items-center gap-1.5 text-xs">
											<span class="text-muted-foreground">USD</span>
											<Input
												class="h-8 w-24 text-right font-mono tabular-nums"
												type="number"
												min="0.01"
												step="0.01"
												aria-label={t('Monthly limit for translating records (USD)')}
												value={a.translationCap}
												oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
													(a.translationCap = event.currentTarget.value)}
												data-assistant-translation
											/>
										</label>
									{/if}
									<SegmentedControl
										label={`${t('Auto-translate marked records')} — ${t('Mode')}`}
										value={a.translationMode}
										on_change={(next) => {
											if (next === 'unlimited' || next === 'cap' || next === 'paused') {
												a.translationMode = next;
											}
										}}
										options={[
											{ value: 'unlimited', label: t('Unlimited') },
											{ value: 'cap', label: t('Monthly cap') },
											{ value: 'paused', label: t('Paused') }
										]}
									/>
								</div>
							</div>
						</div>
					{/if}

					<!-- Per-policy member limits with clickable policy chips -->
					{#if policyNames.length > 0}
						<details
							class="border-t border-border/50 pt-2.5 text-xs"
							open={customPolicyEntries.length > 0}
							data-assistant-policies
						>
							<summary
								class="flex cursor-pointer items-center justify-between gap-2 font-medium text-foreground"
							>
								<span>{t('Per-policy member limits')}</span>
								{#if customPolicyEntries.length > 0}
									<Badge variant="outline" class="tabular-nums">{customPolicyEntries.length}</Badge>
								{/if}
							</summary>
							<p class="mt-1 text-meta">
								{t(
									"A member gets the most generous of their policies' limits; a blank one uses the default above."
								)}
							</p>
							<div class="mt-2.5 grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
								{#each policyNames as policy (policy)}
									<div class="flex items-center gap-2" data-assistant-policy={policy}>
										<button
											type="button"
											onclick={() => on_inspect_policy(policy)}
											data-policy-chip={policy}
											class="min-w-0 flex-1 truncate text-left font-mono text-xs text-foreground underline-offset-4 hover:text-brand hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
											title={policy}
										>
											{policy}
										</button>
										<Input
											class="h-7 w-24 shrink-0 font-mono text-xs tabular-nums"
											type="number"
											min="0"
											step="0.01"
											aria-label={t('{policy} monthly limit (USD)').replace('{policy}', policy)}
											placeholder={t('Default')}
											value={a.policies[policy] ?? ''}
											oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
												(a.policies[policy] = event.currentTarget.value)}
										/>
									</div>
								{/each}
							</div>
						</details>
					{/if}

					<!-- Interactive 3-line Budget Precedence Summary (quiet flat callout, no nested card) -->
					<div class="border-l-2 border-border pl-3 text-xs" data-budget-precedence>
						<p class="text-overline mb-1">{t('How limits apply')}</p>
						<ul class="space-y-1 text-muted-foreground">
							<li>
								{#if resolvedMonthly === 0}
									{t('1. Workspace AI is paused — no AI requests will run.')}
								{:else if resolvedMonthly !== null}
									{t('1. Workspace ceiling of {cap}/month caps all AI spend combined.').replace(
										'{cap}',
										usd(resolvedMonthly)
									)}
								{:else}
									{t('1. Workspace ceiling is unlimited across all AI spend.')}
								{/if}
							</li>
							<li class="flex flex-wrap items-center gap-1">
								<span>
									{resolvedMember === null
										? t('2. Per-member default is unlimited, overridden by any custom policy cap:')
										: t(
												'2. Per-member default is {cap}/month; members holding multiple policies get the most generous cap:'
											).replace('{cap}', usd(resolvedMember))}
								</span>
								{#if customPolicyEntries.length === 0}
									<span>{t('none set.')}</span>
								{:else}
									{#each customPolicyEntries as entry (entry.policy)}
										<button
											type="button"
											onclick={() => on_inspect_policy(entry.policy)}
											class="inline-flex items-center gap-1 rounded-badge border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-micro text-foreground hover:border-border-active hover:bg-surface-hover"
										>
											{entry.policy}: {usd(entry.value)}
										</button>
									{/each}
								{/if}
							</li>
							<li>
								{t('3. Record translation and system agents draw inside the workspace ceiling.')}
							</li>
						</ul>
					</div>
				</section>

				<!-- Models (System 1 & System 2 + collapsible allowlist) -->
				<section class="flex flex-col gap-3 border-t border-border/60 pt-4">
					<p class="text-overline">{t('Models')}</p>
					<div class="grid gap-3 sm:grid-cols-2">
						<label class="flex flex-col gap-1 text-xs" data-assistant-system1>
							<span class="text-muted-foreground">
								{t('System 1: fast decisions (triage, AI filters)')}
							</span>
							<Combobox
								searchable
								clearable
								options={modelOptions(deciders.models)}
								value={a.system1}
								placeholder={`${t('Host default')}: ${labelOf(deciders.models, deciders.default)}`}
								aria-label={t('System 1 model')}
								on_change={(id) => (a.system1 = id)}
							/>
						</label>
						<label class="flex flex-col gap-1 text-xs" data-assistant-system2>
							<span class="text-muted-foreground">{t("System 2: Norbius's default model")}</span>
							<Combobox
								searchable
								clearable
								options={modelOptions(catalog)}
								value={a.system2}
								placeholder={t('Host default')}
								aria-label={t('System 2 model')}
								on_change={(id) => (a.system2 = id)}
							/>
						</label>
					</div>
					{#if catalog.length > 1}
						<details
							class="border-t border-border/50 pt-2.5 text-xs"
							open={a.models.length > 0}
							data-assistant-models
						>
							<summary
								class="flex cursor-pointer items-center justify-between gap-2 font-medium text-foreground"
							>
								<span>{t('Restrict models members may use')}</span>
								{#if a.models.length > 0}
									<Badge variant="outline" class="tabular-nums">{a.models.length}</Badge>
								{/if}
							</summary>
							<p class="mt-1 text-meta">
								{t('None chosen allows every model; with one, members see no model choice.')}
							</p>
							<div class="mt-2 flex flex-col gap-2">
								{#if a.models.length > 0}
									<div class="flex flex-wrap gap-1.5">
										{#each a.models as id (id)}
											<span
												class="inline-flex items-center gap-1 rounded-full border py-0.5 pr-1 pl-2.5 text-xs"
												data-assistant-model={id}
											>
												{labelOf(catalog, id)}
												<button
													type="button"
													class="grid size-5 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
													aria-label={`${t('Remove')} ${id}`}
													onclick={() => (a.models = a.models.filter((x) => x !== id))}
												>
													×
												</button>
											</span>
										{/each}
									</div>
								{/if}
								<Combobox
									searchable
									class="max-w-sm"
									options={modelOptions(catalog.filter((model) => !a.models.includes(model.id)))}
									value={null}
									placeholder={a.models.length === 0 ? t('Every model') : t('Add a model')}
									aria-label={t('Models members may use')}
									on_change={(id) => {
										if (id !== null) a.models = [...a.models, id];
									}}
								/>
							</div>
						</details>
					{/if}
				</section>

				<!-- Unified Triaging Section -->
				<section class="flex flex-col gap-3 border-t border-border/60 pt-4" data-assistant-triaging>
					<div class="flex flex-wrap items-center justify-between gap-2">
						<div class="flex flex-col gap-0.5">
							<p class="text-overline">{t('Triaging')}</p>
							<p class="text-meta">
								{t('Fast System 1 screening across in-app chats, envoys, and inbound channels.')}
							</p>
						</div>
						{#if settings.has_system1 || activeSystem1Label !== null}
							<Badge variant="outline" class="shrink-0 font-mono text-micro">
								{activeSystem1Label ?? t('System 1 active')}
							</Badge>
						{:else}
							<Badge
								variant="outline"
								class="shrink-0 border-tone-warning-border bg-tone-warning-bg text-micro text-tone-warning-text"
							>
								{t('No System 1 model bound')}
							</Badge>
						{/if}
					</div>

					{#if !settings.has_system1 && deciders.models.length === 0}
						<div
							role="status"
							class="flex items-start gap-2 rounded-control border border-tone-warning-border bg-tone-warning-bg px-3 py-2 text-xs text-tone-warning-text"
						>
							<Icon name="lucide:triangle-alert" class="mt-0.5 size-3.5 shrink-0" />
							<span>
								{t(
									'This host has no System 1 model configured. Burst batching, envoy smart triage, and channel classifiers are inactive until one is bound.'
								)}
							</span>
						</div>
					{/if}

					<!-- In-app Norbius burst batching -->
					<div class="flex flex-wrap items-start justify-between gap-3">
						<div class="min-w-0 flex-1">
							<p class="font-medium text-foreground">
								{t('In-app Norbius burst batching')}
							</p>
							<p class="text-meta">
								{t(
									'Holds partial multi-line bursts for up to 3 seconds before replying so Norbius answers once.'
								)}
							</p>
						</div>
						<button
							{...triageSwitch.attrs()}
							aria-label={t('In-app Norbius burst batching')}
							disabled={!settings.has_system1 && deciders.models.length === 0}
							data-assistant-triage-switch
							class="inline-flex shrink-0 items-center gap-2 rounded-control text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
						>
							<span
								class={[
									'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
									a.triage ? 'bg-primary' : 'bg-muted-foreground/30'
								]}
							>
								<span
									class={[
										'inline-block size-3.5 rounded-full bg-background transition-transform',
										a.triage ? 'translate-x-4.5' : 'translate-x-1'
									]}
								></span>
							</span>
							<span class="min-w-[2rem] text-left">{a.triage ? t('On') : t('Off')}</span>
						</button>
					</div>

					<!-- Live status links to Envoys & Channels -->
					<div class="grid gap-2 pt-0.5 sm:grid-cols-2">
						<button
							type="button"
							onclick={() => on_navigate('/workspace/connection/envoys')}
							data-triage-envoys-link
							class="flex items-center justify-between gap-2 rounded-control border border-border/70 px-3 py-2 text-left text-xs transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
						>
							<div class="min-w-0">
								<p class="font-medium text-foreground">{t('Envoys with Smart triage')}</p>
								<p class="text-meta tabular-nums">
									{t('{active} of {total} active')
										.replace('{active}', String(activeTriageEnvoys))
										.replace('{total}', String(totalEnvoys))}
								</p>
							</div>
							<Icon name="lucide:arrow-right" class="size-3.5 shrink-0 text-muted-foreground" />
						</button>
						<button
							type="button"
							onclick={() => on_navigate('/workspace/connection/channels')}
							data-triage-channels-link
							class="flex items-center justify-between gap-2 rounded-control border border-border/70 px-3 py-2 text-left text-xs transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-hidden"
						>
							<div class="min-w-0">
								<p class="font-medium text-foreground">{t('Channels with filtering')}</p>
								<p class="text-meta tabular-nums">
									{t('{configured} of {total} configured')
										.replace('{configured}', String(configuredFilterChannels))
										.replace('{total}', String(totalChannels))}
								</p>
							</div>
							<Icon name="lucide:arrow-right" class="size-3.5 shrink-0 text-muted-foreground" />
						</button>
					</div>
				</section>

				<!-- System Agents & Capabilities -->
				<section
					class="flex flex-col gap-3.5 border-t border-border/60 pt-4 text-xs"
					aria-labelledby="assistant-system-heading"
					data-assistant-system
				>
					<div class="flex flex-col gap-0.5">
						<p id="assistant-system-heading" class="text-overline">
							{t('System agents & capabilities')}
						</p>
						<p class="text-meta">
							{t(
								"Agents that work with no person attending. They never merge or control a page, and one an automation starts cannot do what needs a person's confirmation."
							)}
						</p>
					</div>

					<label class="flex items-start gap-2.5">
						<Checkbox class="mt-0.5" bind:checked={a.system.automations} />
						<span>
							<span class="font-medium text-foreground">{t('Let automations start agents')}</span>
							<span class="block text-meta">
								{t('An automation may hand work to an agent, under its own policies.')}
							</span>
						</span>
					</label>

					{#if a.system.automations}
						<div class="flex flex-col gap-2.5 pt-0.5">
							<div class="flex flex-wrap items-center justify-between gap-2">
								<span class="font-medium text-foreground">
									{t('Monthly limit for system agents (USD)')}
								</span>
								<div class="flex flex-wrap items-center gap-2">
									{#if a.system.monthlyMode === 'cap'}
										<label class="inline-flex items-center gap-1.5 text-xs">
											<span class="text-muted-foreground">USD</span>
											<Input
												class="h-8 w-24 text-right font-mono tabular-nums"
												type="number"
												min="0.01"
												step="0.01"
												aria-label={t('Monthly limit for system agents (USD)')}
												value={a.system.monthlyCap}
												oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
													(a.system.monthlyCap = event.currentTarget.value)}
											/>
										</label>
									{/if}
									<SegmentedControl
										label={`${t('Monthly limit for system agents (USD)')} — ${t('Mode')}`}
										value={a.system.monthlyMode}
										on_change={(next) => {
											if (next === 'unlimited' || next === 'cap') a.system.monthlyMode = next;
										}}
										options={[
											{ value: 'unlimited', label: t('Unlimited') },
											{ value: 'cap', label: t('Monthly cap') }
										]}
									/>
								</div>
							</div>
							<div class="flex flex-wrap items-center justify-between gap-2">
								<span class="font-medium text-foreground">
									{t('Limit for one piece of work (USD)')}
								</span>
								<div class="flex flex-wrap items-center gap-2">
									{#if a.system.taskMode === 'cap'}
										<label class="inline-flex items-center gap-1.5 text-xs">
											<span class="text-muted-foreground">USD</span>
											<Input
												class="h-8 w-24 text-right font-mono tabular-nums"
												type="number"
												min="0.01"
												step="0.01"
												aria-label={t('Limit for one piece of work (USD)')}
												value={a.system.taskCap}
												oninput={(event: Event & { currentTarget: HTMLInputElement }) =>
													(a.system.taskCap = event.currentTarget.value)}
											/>
										</label>
									{/if}
									<SegmentedControl
										label={`${t('Limit for one piece of work (USD)')} — ${t('Mode')}`}
										value={a.system.taskMode}
										on_change={(next) => {
											if (next === 'unlimited' || next === 'cap') a.system.taskMode = next;
										}}
										options={[
											{ value: 'unlimited', label: t('Unlimited') },
											{ value: 'cap', label: t('Monthly cap') }
										]}
									/>
								</div>
							</div>
						</div>
					{/if}

					<!-- Personal MCP toggle -->
					<div
						class="flex flex-wrap items-start justify-between gap-3 pt-1"
						data-assistant-personal-mcp
					>
						<div class="min-w-0 flex-1">
							<p class="font-medium text-foreground">
								{t('Allow members to connect personal MCP servers')}
							</p>
							<p class="text-meta">
								{t(
									'External MCP servers receive workspace data in tool arguments. Members connect their own sign-in and approve tools individually; envoys and system agents never use personal MCP servers.'
								)}
							</p>
						</div>
						<button
							{...personalMcpSwitch.attrs()}
							aria-label={t('Allow members to connect personal MCP servers')}
							data-personal-mcp-switch
							class="inline-flex shrink-0 items-center gap-2 rounded-control text-xs font-medium text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
						>
							<span
								class={[
									'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
									a.personal_mcp ? 'bg-primary' : 'bg-muted-foreground/30'
								]}
							>
								<span
									class={[
										'inline-block size-3.5 rounded-full bg-background transition-transform',
										a.personal_mcp ? 'translate-x-4.5' : 'translate-x-1'
									]}
								></span>
							</span>
							<span class="min-w-[2rem] text-left">{a.personal_mcp ? t('On') : t('Off')}</span>
						</button>
					</div>

					<!-- Quiet status link to Workspace Memory -->
					<div
						class="flex items-center justify-between gap-2 border-t border-border/50 pt-2.5 text-xs"
					>
						<span class="text-muted-foreground">{t('Workspace memory & auto-tidying')}</span>
						<button
							type="button"
							onclick={() => on_navigate('/workspace/command-center/memory/workspace')}
							class="inline-flex items-center gap-1 font-medium text-brand-text hover:underline"
							data-assistant-memory-link
						>
							{t('Open workspace memory')}
							<Icon name="lucide:arrow-right" class="size-3.5" />
						</button>
					</div>
				</section>
			</div>
		</Scroll>

		<Cluster gap="sm" justify="end" class="shrink-0 border-t border-border/60 pt-3">
			<Button type="submit" disabled={saving} data-assistant-save>
				{#if saving}<Spinner class="size-3.5" />{/if}
				<SteadyLabel
					text={saving ? t('Saving…') : t('Save')}
					other={saving ? t('Save') : t('Saving…')}
				/>
			</Button>
		</Cluster>
	</form>
{/if}
