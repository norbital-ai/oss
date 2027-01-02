<!-- Which system notifications the workspace sends, in the bell and on the channels switched on for each member. -->
<script lang="ts">
	import { Effect } from 'effect';
	import { Badge, Button, Input, Spinner, TableSkeleton, toast } from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { Cluster, Scroll } from '@norbital-ai/ui/layout';
	import type { ShellApi } from '../api-types.ts';

	let {
		api,
		t,
		locale
	}: {
		api: Pick<ShellApi, 'alerts' | 'settings_op'>;
		t: (key: string) => string;
		locale: string;
	} = $props();

	const alerts = observe_once(() => api.alerts());
	type SaveState =
		| { readonly kind: 'idle' }
		| { readonly kind: 'saving' }
		| { readonly kind: 'failed'; readonly message: string };
	let saving = $state<SaveState>({ kind: 'idle' });

	let automationFailed = $state(true);
	let integrationFailed = $state(true);
	let aiSpend = $state(true);
	let aiSpendThreshold = $state('80');
	let storageNearlyFull = $state(true);
	let maintenance = $state(true);
	let deployments = $state(true);
	let bulletinAdmin = $state(true);

	watch(
		() => alerts.current?.settings,
		(settings) => {
			if (settings === undefined) return;
			automationFailed = settings.automation_failed;
			integrationFailed = settings.integration_failed;
			aiSpend = settings.ai_spend_threshold_pct !== null;
			aiSpendThreshold = String(settings.ai_spend_threshold_pct ?? 80);
			storageNearlyFull = settings.storage_nearly_full;
			maintenance = settings.maintenance;
			deployments = settings.deployments;
			bulletinAdmin = settings.bulletin_admin;
		}
	);

	const save = (event: SubmitEvent) => {
		event.preventDefault();
		saving = { kind: 'saving' };
		fork(
			api
				.settings_op('set_alerts', {
					automation_failed: automationFailed,
					integration_failed: integrationFailed,
					ai_spend_threshold_pct: aiSpend ? Number(aiSpendThreshold) : null,
					storage_nearly_full: storageNearlyFull,
					maintenance,
					deployments,
					bulletin_admin: bulletinAdmin
				})
				.pipe(
					Effect.andThen(alerts.refetch()),
					Effect.match({
						onSuccess: () => {
							saving = { kind: 'idle' };
							toast.success(t('Workspace alert settings saved.'));
						},
						onFailure: (error) => {
							saving = { kind: 'failed', message: error.message };
						}
					})
				)
		);
	};

	const money = (usd: number) =>
		new Intl.NumberFormat(locale, {
			style: 'currency',
			currency: 'USD',
			maximumFractionDigits: usd > 0 && usd < 1 ? 4 : 2
		}).format(usd);
</script>

{#if alerts.current !== undefined}
	{@const { ai_monthly_cap: cap, ai_monthly_spent: spent } = alerts.current}
	<form onsubmit={save} class="flex h-full min-h-0 flex-1 flex-col gap-3" data-workspace-alerts>
		<Scroll name="workspace-alerts" size="fill">
			<div class="flex w-full flex-col gap-5 pb-4 text-xs">
				<div class="flex flex-col gap-0.5 border-b border-border/60 pb-3">
					<h2 class="text-sm font-semibold">{t('System notifications')}</h2>
					<p class="text-meta">
						{t(
							'Choose which system-level notifications this workspace sends. Each one lands in the app; a member’s other channels are switched on in their Notifications settings or in People.'
						)}
					</p>
				</div>

				<div class="flex flex-col gap-3">
					<p class="text-overline">{t('Reliability & usage')}</p>
					<label class="flex items-start gap-2.5">
						<input type="checkbox" class="mt-0.5" bind:checked={automationFailed} />
						<span>
							<strong class="block font-medium text-foreground">{t('Automation failures')}</strong>
							<span class="text-meta">
								{t('Alert when any scheduled, event, or manual automation finishes with an error.')}
							</span>
						</span>
					</label>
					<label class="flex items-start gap-2.5">
						<input type="checkbox" class="mt-0.5" bind:checked={integrationFailed} />
						<span>
							<strong class="block font-medium text-foreground">
								{t('Integration & sync failures')}
							</strong>
							<span class="text-meta">
								{t('Alert when a connection or sync fails, or a message cannot be sent.')}
							</span>
						</span>
					</label>
					<label class="flex items-start gap-2.5">
						<input type="checkbox" class="mt-0.5" bind:checked={storageNearlyFull} />
						<span>
							<strong class="block font-medium text-foreground"
								>{t('Storage capacity warnings')}</strong
							>
							<span class="text-meta">
								{t(
									'Alert administrators when the workspace database approaches its storage limit.'
								)}
							</span>
						</span>
					</label>
					<div class="flex flex-wrap items-center justify-between gap-3">
						<label class="flex min-w-0 flex-1 items-start gap-2.5">
							<input type="checkbox" class="mt-0.5" bind:checked={aiSpend} />
							<span>
								<span class="flex flex-wrap items-center gap-1.5">
									<strong class="font-medium text-foreground">
										{t('Monthly AI budget threshold')}
									</strong>
									{#if cap === null || cap <= 0}
										<Badge variant="outline">{t('No monthly limit set')}</Badge>
									{/if}
								</span>
								<span class="text-meta block">
									{#if cap !== null && cap > 0}
										{t('Current month')}: {money(spent)} / {money(cap)} ({Math.round(
											(spent / cap) * 100
										)}%)
									{:else}
										{t(
											'Set a workspace monthly AI limit in Settings → Organization → Assistant to activate budget alerts.'
										)}
									{/if}
								</span>
							</span>
						</label>
						{#if aiSpend}
							<label class="inline-flex shrink-0 items-center gap-1.5 text-xs">
								<span class="text-meta">{t('Alert threshold (%)')}</span>
								<Input
									class="h-7 w-16 text-right font-mono tabular-nums"
									type="number"
									min="1"
									max="100"
									required
									bind:value={aiSpendThreshold}
								/>
							</label>
						{/if}
					</div>
				</div>

				<div class="flex flex-col gap-3 border-t border-border/60 pt-4">
					<p class="text-overline">{t('Workspace lifecycle & Bulletin')}</p>
					<label class="flex items-start gap-2.5">
						<input type="checkbox" class="mt-0.5" bind:checked={maintenance} />
						<span>
							<strong class="block font-medium text-foreground">{t('Maintenance notices')}</strong>
							<span class="text-meta">
								{t(
									'Notify members when maintenance is scheduled or cancelled, and alert administrators if it fails.'
								)}
							</span>
						</span>
					</label>
					<label class="flex items-start gap-2.5">
						<input type="checkbox" class="mt-0.5" bind:checked={deployments} />
						<span>
							<strong class="block font-medium text-foreground"
								>{t('Deployments & runtime updates')}</strong
							>
							<span class="text-meta">
								{t(
									'Notify administrators when changes merge to live or the workspace runtime upgrades.'
								)}
							</span>
						</span>
					</label>
					<label class="flex items-start gap-2.5">
						<input type="checkbox" class="mt-0.5" bind:checked={bulletinAdmin} />
						<span>
							<strong class="block font-medium text-foreground"
								>{t('Bulletin & Norbius escalations')}</strong
							>
							<span class="text-meta">
								{t(
									'Notify administrators about new tickets, merge requests, Norbius questions, and stalled Auto-fix queues.'
								)}
							</span>
						</span>
					</label>
				</div>
			</div>
		</Scroll>

		<Cluster gap="sm" justify="between" class="shrink-0 border-t border-border/60 pt-3">
			<span role="alert" class="text-xs text-destructive">
				{saving.kind === 'failed' ? saving.message : ''}
			</span>
			<Button type="submit" disabled={saving.kind === 'saving'}>
				{#if saving.kind === 'saving'}<Spinner class="size-3.5" />{/if}
				{t(saving.kind === 'saving' ? 'Saving…' : 'Save alert settings')}
			</Button>
		</Cluster>
	</form>
{:else if alerts.error !== undefined}
	<p role="alert" class="text-xs text-destructive">{alerts.error.message}</p>
{:else}
	<TableSkeleton />
{/if}
