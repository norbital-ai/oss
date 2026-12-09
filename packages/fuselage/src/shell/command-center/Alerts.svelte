<!-- Which of the workspace's own failures its administrators hear of, in the bell and by their own email or SMS. -->
<script lang="ts">
	import { Effect } from 'effect';
	import { Badge, Button, Input, Spinner, TableSkeleton, toast } from '@norbital-ai/ui';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { fork, observe_once } from '@norbital-ai/ui/effect';
	import { Scroll } from '@norbital-ai/ui/layout';
	import type { ShellApi } from '../api-types.ts';

	let {
		api,
		t,
		locale
	}: {
		api: Pick<ShellApi, 'alerts' | 'save_alerts'>;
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
	watch(
		() => alerts.current?.settings,
		(settings) => {
			if (settings === undefined) return;
			automationFailed = settings.automation_failed;
			integrationFailed = settings.integration_failed;
			aiSpend = settings.ai_spend_threshold_pct !== null;
			aiSpendThreshold = String(settings.ai_spend_threshold_pct ?? 80);
		}
	);

	const save = (event: SubmitEvent) => {
		event.preventDefault();
		saving = { kind: 'saving' };
		fork(
			api
				.save_alerts({
					automation_failed: automationFailed,
					integration_failed: integrationFailed,
					ai_spend_threshold_pct: aiSpend ? Number(aiSpendThreshold) : null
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
	<Scroll name="workspace-alerts" size="fill">
		<form onsubmit={save} class="flex max-w-2xl flex-col gap-4 pb-4 text-xs">
			<div class="flex flex-col gap-0.5 border-b border-border/60 pb-3">
				<h2 class="text-sm font-semibold">{t('Workspace alerts')}</h2>
				<p class="text-meta">
					{t(
						'Administrators hear of each problem once a day, in the bell and by the email or SMS they chose under Notifications.'
					)}
				</p>
			</div>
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
			<div class="flex flex-col gap-2">
				<label class="flex items-start gap-2.5">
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
					<label class="ml-6 flex max-w-44 flex-col gap-1">
						<span class="text-meta">{t('Alert threshold (%)')}</span>
						<Input type="number" min="1" max="100" required bind:value={aiSpendThreshold} />
					</label>
				{/if}
			</div>
			<div class="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
				<span role="alert" class="text-destructive">
					{saving.kind === 'failed' ? saving.message : ''}
				</span>
				<Button type="submit" class="h-8 px-3 text-xs" disabled={saving.kind === 'saving'}>
					{#if saving.kind === 'saving'}<Spinner class="size-3.5" />{/if}
					{t(saving.kind === 'saving' ? 'Saving…' : 'Save alert settings')}
				</Button>
			</div>
		</form>
	</Scroll>
{:else if alerts.error !== undefined}
	<p role="alert" class="text-xs text-destructive">{alerts.error.message}</p>
{:else}
	<TableSkeleton />
{/if}
