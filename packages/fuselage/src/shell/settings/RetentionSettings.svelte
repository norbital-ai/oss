<!--
	Settings → Organization → Data retention (`/workspace/organization/retention`):
	Footgun-free preset-driven retention controls with Quick Profiles, an interactive cutoff timeline
	in workspace time, lazy dry-run impact preview (`GET /__fuselage/shell/settings/retention-preview`,
	0 ms preset switching), shortening confirmation dialog, and a Data Safety Ledger.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		Badge,
		Button,
		confirm_action,
		Icon,
		Spinner,
		SteadyLabel,
		toast
	} from '@norbital-ai/ui';
	import { Cluster, Inline, Scroll, Stack } from '@norbital-ai/ui/layout';
	import type { Json } from '../../decl/values.ts';
	import type { Retention } from '../../protocol/shell-schemas.ts';
	import type { ShellBoot } from '../nav.ts';
	import type { ShellApi } from '../api-types.ts';

	const RUN_PRESETS = [30, 90, 180, 365] as const;
	const NOTIF_PRESETS = [7, 30, 90, 180] as const;
	const PROFILES = [
		{ id: 'compact', title: 'Compact', runs: 30, notifications: 7, recommended: false },
		{ id: 'balanced', title: 'Balanced', runs: 90, notifications: 30, recommended: true },
		{ id: 'extended', title: 'Extended', runs: 365, notifications: 90, recommended: false }
	] as const;
	const DAY_MS = 86_400_000;

	let {
		api,
		t,
		locale,
		workspace,
		retention,
		on_save
	}: {
		api: Pick<ShellApi, 'retention_preview'>;
		t: (key: string) => string;
		locale: string;
		workspace: Pick<ShellBoot['workspace'], 'tz'>;
		retention: Retention;
		on_save: (input: { notifications_days: number; runs_days: number }) => Effect.Effect<Json | undefined>;
	} = $props();

	const previewRead = observe_once(() => api.retention_preview());
	const preview = $derived(previewRead.current ?? null);

	let runsDays = $state(90);
	let notificationsDays = $state(30);
	let dirtyTouched = $state(false);

	watch(
		() => retention,
		(saved) => {
			if (!dirtyTouched) {
				runsDays = saved.runs_days;
				notificationsDays = saved.notifications_days;
			}
		}
	);

	const runOptions = $derived(
		[...new Set<number>([...RUN_PRESETS, retention.runs_days])].sort((a, b) => a - b)
	);
	const notifOptions = $derived(
		[...new Set<number>([...NOTIF_PRESETS, retention.notifications_days])].sort((a, b) => a - b)
	);

	// Derived directly from (runsDays, notificationsDays) — zero extra state booleans.
	const activeProfile = $derived(
		PROFILES.find((p) => p.runs === runsDays && p.notifications === notificationsDays)?.id ?? 'custom'
	);
	const isDirty = $derived(
		runsDays !== retention.runs_days || notificationsDays !== retention.notifications_days
	);

	// Build formatters once per (locale, tz) — never per render or helper call.
	const dateFormatter = $derived(
		new Intl.DateTimeFormat(locale, {
			dateStyle: 'medium',
			timeZone: workspace.tz
		})
	);
	const numberFormatter = $derived(new Intl.NumberFormat(locale));
	const fmtNum = (n: number) => numberFormatter.format(n);
	const daysLabel = (days: number) =>
		days === 365 ? t('1 year') : t('{n} days').replace('{n}', String(days));

	const nowMs = Date.now();
	const todayLabel = $derived(dateFormatter.format(new Date(nowMs)));
	const runsCutoffLabel = $derived(dateFormatter.format(new Date(nowMs - runsDays * DAY_MS)));
	const notifCutoffLabel = $derived(
		dateFormatter.format(new Date(nowMs - notificationsDays * DAY_MS))
	);

	// Timeline bar kept fraction on a 365-day visual scale (clamped so 7d stays clearly visible).
	const timelinePct = (days: number) => Math.max(8, Math.min(100, Math.round((days / 365) * 100)));

	// 0 ms lookup against pre-bucketed preview counts.
	const runsRemoved = $derived(preview?.runs.older_than[String(runsDays)] ?? 0);
	const outboxRemoved = $derived(preview?.runs.outbox_older_than[String(runsDays)] ?? 0);
	const channelNoticesRemoved = $derived(
		preview?.runs.channel_notices_older_than[String(runsDays)] ?? 0
	);
	const runsKept = $derived(
		preview === null ? 0 : Math.max(0, preview.runs.total_finished - runsRemoved)
	);
	const notifsRemoved = $derived(preview?.notifications.older_than[String(notificationsDays)] ?? 0);
	const notifsKept = $derived(
		preview === null ? 0 : Math.max(0, preview.notifications.total_read - notifsRemoved)
	);
	const unreadCount = $derived(preview?.notifications.total_unread ?? 0);

	const shorteningRuns = $derived(runsDays < retention.runs_days);
	const shorteningNotifs = $derived(notificationsDays < retention.notifications_days);
	const shorteningAffectedRuns = $derived(
		shorteningRuns ? runsRemoved + outboxRemoved + channelNoticesRemoved : 0
	);
	const shorteningAffectedNotifs = $derived(shorteningNotifs ? notifsRemoved : 0);
	const shorteningWithImpact = $derived(
		shorteningAffectedRuns > 0 || shorteningAffectedNotifs > 0
	);

	let saving = $state(false);

	function pickProfile(runs: number, notifications: number): void {
		dirtyTouched = true;
		runsDays = runs;
		notificationsDays = notifications;
	}

	function reset(): void {
		dirtyTouched = false;
		runsDays = retention.runs_days;
		notificationsDays = retention.notifications_days;
	}

	const submit = Effect.fn('RetentionSettings.save')(function* () {
		if (!isDirty || saving) return;
		if (shorteningWithImpact) {
			const parts: string[] = [];
			if (shorteningRuns && runsRemoved > 0) {
				parts.push(
					t('{count} finished runs older than {date}')
						.replace('{count}', fmtNum(runsRemoved))
						.replace('{date}', runsCutoffLabel)
				);
			}
			if (shorteningRuns && outboxRemoved > 0) {
				parts.push(
					t('{count} completed sync receipts older than {date}')
						.replace('{count}', fmtNum(outboxRemoved))
						.replace('{date}', runsCutoffLabel)
				);
			}
			if (shorteningRuns && channelNoticesRemoved > 0) {
				parts.push(
					t('{count} channel-only notices older than {date}')
						.replace('{count}', fmtNum(channelNoticesRemoved))
						.replace('{date}', runsCutoffLabel)
				);
			}
			if (shorteningNotifs && notifsRemoved > 0) {
				parts.push(
					t('{count} read notifications older than {date}')
						.replace('{count}', fmtNum(notifsRemoved))
						.replace('{date}', notifCutoffLabel)
				);
			}
			const confirmed = yield* confirm_action({
				title: t('Shorten retention window?'),
				body: t(
					'On the next daily cleanup, the workspace will permanently remove {items}. Business records, files, chats, and unread notifications stay untouched.'
				).replace('{items}', parts.join(', ')),
				confirm_label: t('Save retention policy'),
				cancel_label: t('Cancel'),
				destructive: true
			});
			if (!confirmed) return;
		}
		saving = true;
		const res = yield* on_save({
			notifications_days: notificationsDays,
			runs_days: runsDays
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					saving = false;
				})
			)
		);
		if (res !== undefined) {
			dirtyTouched = false;
			yield* previewRead.refetch();
			toast.success(t('Data retention policy saved.'));
		}
	});
</script>

<form
	class="flex h-full min-h-0 flex-1 flex-col gap-3"
	data-retention-settings
	onsubmit={(event) => {
		event.preventDefault();
		fork(submit());
	}}
>
	<Scroll name="retention-settings" size="fill" layout="stack" gap="md">
		<div class="flex max-w-3xl flex-col gap-4">
			<!-- Header & last automatic pass status -->
			<div class="flex flex-wrap items-start justify-between gap-2">
				<div class="min-w-0 flex-1">
					<h3 class="text-sm font-medium text-foreground">{t('Data retention')}</h3>
					<p class="mt-0.5 text-meta">
						{t(
							'Choose how long temporary operational history stays in this workspace. Business records, uploaded files, chats, and unread notifications are never deleted.'
						)}
					</p>
				</div>
				<Badge variant="outline" class="shrink-0 tabular-nums" data-retention-last-pass>
					{#if preview === null && previewRead.loading}
						{t('Loading…')}
					{:else if preview?.last_pass_day}
						{t('Last daily cleanup: {day} (auto)').replace('{day}', preview.last_pass_day)}
					{:else}
						{t('Daily cleanup: automatic')}
					{/if}
				</Badge>
			</div>

			<!-- Quick Profiles -->
			<section class="flex flex-col gap-2" data-retention-profiles>
				<div class="flex items-center justify-between gap-2">
					<span class="text-overline">{t('Quick profile')}</span>
					{#if activeProfile === 'custom'}
						<Badge variant="outline">{t('Custom')}</Badge>
					{/if}
				</div>
				<div class="grid gap-2 sm:grid-cols-3">
					{#each PROFILES as profile (profile.id)}
						{@const selected = activeProfile === profile.id}
						<button
							type="button"
							aria-pressed={selected}
							data-retention-profile={profile.id}
							onclick={() => pickProfile(profile.runs, profile.notifications)}
							class="flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring {selected
								? 'border-ring bg-surface-active ring-1 ring-inset ring-ring'
								: 'border-border bg-card hover:bg-surface-hover'}"
						>
							<Inline gap="xs" align="center" justify="between" class="w-full">
								<span class="truncate text-sm font-medium text-foreground">
									{t(profile.title)}
								</span>
								{#if profile.recommended}
									<Badge variant="brand" class="shrink-0 text-tiny">{t('Recommended')}</Badge>
								{/if}
							</Inline>
							<span class="text-meta tabular-nums">
								{t('{runs} runs · {notifs} read')
									.replace('{runs}', daysLabel(profile.runs))
									.replace('{notifs}', daysLabel(profile.notifications))}
							</span>
						</button>
					{/each}
				</div>
			</section>

			<!-- Interactive Cutoff Timeline -->
			<section
				class="flex flex-col gap-3 rounded-lg border border-border bg-card p-4"
				data-retention-timeline
			>
				<div class="flex flex-wrap items-center justify-between gap-2">
					<span class="text-overline">{t('Cutoff timeline')}</span>
					<span class="font-mono text-micro text-muted-foreground">{workspace.tz}</span>
				</div>
				<div class="flex items-center justify-between text-micro text-muted-foreground">
					<span>{t('Removed after cutoff')}</span>
					<span>{t('Kept until today')}</span>
				</div>

				<!-- Finished runs track -->
				<div class="flex flex-col gap-1" data-timeline-runs>
					<div class="flex items-center justify-between gap-2 text-xs">
						<span class="font-medium text-foreground">{t('Finished runs')}</span>
						<span class="font-medium text-foreground tabular-nums">{daysLabel(runsDays)}</span>
					</div>
					<div class="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
						<div
							class="h-full bg-muted-foreground/20"
							style="width: {100 - timelinePct(runsDays)}%"
						></div>
						<div class="h-full bg-primary" style="width: {timelinePct(runsDays)}%"></div>
					</div>
					<div class="flex items-center justify-between text-micro text-muted-foreground tabular-nums">
						<span>{runsCutoffLabel}</span>
						<span>{todayLabel}</span>
					</div>
				</div>

				<!-- Read notifications track -->
				<div class="flex flex-col gap-1" data-timeline-notifications>
					<div class="flex items-center justify-between gap-2 text-xs">
						<span class="font-medium text-foreground">{t('Read notifications')}</span>
						<span class="font-medium text-foreground tabular-nums">
							{daysLabel(notificationsDays)}
						</span>
					</div>
					<div class="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
						<div
							class="h-full bg-muted-foreground/20"
							style="width: {100 - timelinePct(notificationsDays)}%"
						></div>
						<div class="h-full bg-primary" style="width: {timelinePct(notificationsDays)}%"></div>
					</div>
					<div class="flex items-center justify-between text-micro text-muted-foreground tabular-nums">
						<span>{notifCutoffLabel}</span>
						<span>{todayLabel}</span>
					</div>
				</div>
			</section>

			<!-- Retention Windows Preset Pills -->
			<section class="flex flex-col gap-4 rounded-lg border border-border bg-card p-4">
				<span class="text-overline">{t('Retention windows')}</span>

				<Stack gap="xs" data-retention-runs-presets>
					<span class="text-sm font-medium text-foreground">{t('Finished automation runs')}</span>
					<div class="flex flex-wrap gap-1.5" role="group" aria-label={t('Finished automation runs')}>
						{#each runOptions as days (days)}
							{@const active = runsDays === days}
							<button
								type="button"
								aria-pressed={active}
								data-runs-preset={days}
								onclick={() => {
									dirtyTouched = true;
									runsDays = days;
								}}
								class="min-h-8 rounded-md border px-3 text-xs font-medium tabular-nums transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 {active
									? 'border-primary bg-primary text-primary-foreground'
									: 'border-border-control bg-background text-foreground hover:bg-surface-hover'}"
							>
								{daysLabel(days)}
							</button>
						{/each}
					</div>
					<p class="text-meta">
						{t(
							'Includes completed sync outbox receipts and channel-only notices. Active sync cursors and unresolved sync errors are always kept.'
						)}
					</p>
				</Stack>

				<Stack gap="xs" data-retention-notifications-presets>
					<span class="text-sm font-medium text-foreground">{t('Read notifications')}</span>
					<div class="flex flex-wrap gap-1.5" role="group" aria-label={t('Read notifications')}>
						{#each notifOptions as days (days)}
							{@const active = notificationsDays === days}
							<button
								type="button"
								aria-pressed={active}
								data-notifications-preset={days}
								onclick={() => {
									dirtyTouched = true;
									notificationsDays = days;
								}}
								class="min-h-8 rounded-md border px-3 text-xs font-medium tabular-nums transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-11 {active
									? 'border-primary bg-primary text-primary-foreground'
									: 'border-border-control bg-background text-foreground hover:bg-surface-hover'}"
							>
								{daysLabel(days)}
							</button>
						{/each}
					</div>
					<p class="text-meta">
						{t('Applies only after a member marks a notification as read.')}
					</p>
				</Stack>
			</section>

			<!-- Next Cleanup Preview -->
			<section
				class="flex flex-col gap-2.5 rounded-lg border border-border bg-card p-4"
				data-retention-preview
			>
				<Inline gap="xs" align="center" justify="between">
					<span class="text-overline">{t('Next cleanup preview')}</span>
					{#if previewRead.loading}
						<Spinner class="size-3.5" />
					{/if}
				</Inline>
				{#if previewRead.error !== undefined}
					<p role="alert" class="text-xs text-destructive">{previewRead.error.message}</p>
				{:else if preview === null}
					<p class="text-meta">{t('Calculating cleanup preview…')}</p>
				{:else}
					<ul class="space-y-1.5 text-xs text-foreground tabular-nums">
						<li>
							{t('{removed} finished runs will be removed ({kept} kept since {date})')
								.replace('{removed}', fmtNum(runsRemoved))
								.replace('{kept}', fmtNum(runsKept))
								.replace('{date}', runsCutoffLabel)}
						</li>
						{#if outboxRemoved > 0 || channelNoticesRemoved > 0}
							<li class="text-muted-foreground">
								{t('Also removes {outbox} completed sync receipts and {channel} channel-only notices.')
									.replace('{outbox}', fmtNum(outboxRemoved))
									.replace('{channel}', fmtNum(channelNoticesRemoved))}
							</li>
						{/if}
						<li>
							{t(
								'{removed} read notifications will be removed ({kept} kept · {unread} unread never touched)'
							)
								.replace('{removed}', fmtNum(notifsRemoved))
								.replace('{kept}', fmtNum(notifsKept))
								.replace('{unread}', fmtNum(unreadCount))}
						</li>
					</ul>
					{#if shorteningWithImpact}
						<div
							role="status"
							class="flex items-start gap-2 rounded-md border border-tone-warning-border bg-tone-warning-bg px-3 py-2 text-xs text-tone-warning-text"
							data-retention-shortening-warning
						>
							<Icon name="lucide:triangle-alert" class="mt-0.5 size-4 shrink-0" />
							<span>
								{t(
									'Shortening this window will permanently remove existing rows older than the new cutoff on the next daily cleanup. You will be asked to confirm before saving.'
								)}
							</span>
						</div>
					{/if}
				{/if}
			</section>

			<!-- Data Safety Ledger -->
			<section
				class="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/20 p-4"
				data-retention-safety-ledger
			>
				<span class="text-overline">{t('What stays safe & what the platform manages')}</span>
				<dl class="divide-y divide-border/60 text-xs">
					<div class="grid gap-1 py-2 sm:grid-cols-[14rem_1fr]">
						<dt class="font-medium text-foreground">{t('Business records & files')}</dt>
						<dd class="text-muted-foreground">
							{t('Kept indefinitely (256 revisions per row plus full initial anchor).')}
						</dd>
					</div>
					<div class="grid gap-1 py-2 sm:grid-cols-[14rem_1fr]">
						<dt class="font-medium text-foreground">{t('Unread notifications')}</dt>
						<dd class="text-muted-foreground">{t('Kept until read.')}</dd>
					</div>
					<div class="grid gap-1 py-2 sm:grid-cols-[14rem_1fr]">
						<dt class="font-medium text-foreground">{t('Conversations & memory')}</dt>
						<dd class="text-muted-foreground">
							{t('Kept indefinitely (7-day routing hints expire automatically).')}
						</dd>
					</div>
					<div class="grid gap-1 py-2 sm:grid-cols-[14rem_1fr]">
						<dt class="font-medium text-foreground">{t('Audit trail & runtime logs')}</dt>
						<dd class="text-muted-foreground">
							{t('30-day rolling window (platform-managed, append-only).')}
						</dd>
					</div>
					<div class="grid gap-1 py-2 sm:grid-cols-[14rem_1fr]">
						<dt class="font-medium text-foreground">{t('System hygiene')}</dt>
						<dd class="text-muted-foreground">
							{t('Daily automatic cleanup of expired sessions, challenges, and rate counters.')}
						</dd>
					</div>
				</dl>
			</section>
		</div>
	</Scroll>

	<Cluster gap="sm" justify="end" class="shrink-0 border-t border-border pt-3">
		{#if isDirty}
			<Button type="button" variant="ghost" disabled={saving} onclick={reset}>
				{t('Reset')}
			</Button>
		{/if}
		<Button type="submit" disabled={!isDirty || saving} data-retention-save>
			{#if saving}<Spinner class="size-3.5" />{/if}
			<SteadyLabel
				text={saving ? t('Saving…') : t('Save retention policy')}
				other={saving ? t('Save retention policy') : t('Saving…')}
			/>
		</Button>
	</Cluster>
</form>
