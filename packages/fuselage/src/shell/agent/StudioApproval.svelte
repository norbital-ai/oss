<!--
	One bounded card per held update: a short summary, disclosed data/version details, visible data-loss warnings and
	fixed decision controls. The native approval still runs once as the requestor and follows the real merge outcome.
-->
<script lang="ts">
	import { Effect, Option, Schema } from 'effect';
	import { fork } from '@norbital-ai/ui/effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import { Alert, Button, Icon, PreviewFrame } from '@norbital-ai/ui';
	import { Inline, Scroll } from '@norbital-ai/ui/layout';
	import {
		impact_lines,
		step_name,
		type StudioChangeSet,
		type StudioPreview,
		type StudioView
	} from '@norbital-ai/host-api';
	import type { AgentRow } from '../../protocol/wire.ts';
	import type { ShellApi } from '../api-types.ts';
	import { date_time } from '../i18n.ts';

	let {
		api,
		studio,
		step,
		t,
		zone
	}: {
		api: ShellApi;
		studio: StudioView | undefined;
		step: AgentRow;
		zone?: string | undefined;
		t: (key: string) => string;
	} = $props();

	const MergeArgs = Schema.fromJsonString(
		Schema.Struct({
			summary: Schema.optionalKey(Schema.String),
			commit: Schema.optionalKey(Schema.String)
		})
	);
	const MergeResult = Schema.fromJsonString(
		Schema.Struct({
			merge: Schema.optionalKey(Schema.NullOr(Schema.String)),
			commit: Schema.optionalKey(Schema.String),
			approval: Schema.optionalKey(
				Schema.NullOr(
					Schema.Struct({
						head: Schema.optionalKey(Schema.String),
						op: Schema.optionalKey(
							Schema.Struct({
								op: Schema.String,
								id: Schema.optionalKey(Schema.String)
							})
						)
					})
				)
			)
		})
	);
	const id = $derived(step.tool?.approval);
	const parsedArgs = $derived(
		Option.getOrUndefined(Schema.decodeUnknownOption(MergeArgs)(step.tool?.args))
	);
	const summary = $derived(parsedArgs?.summary);
	const parsedResult = $derived(
		Option.getOrUndefined(Schema.decodeUnknownOption(MergeResult)(step.tool?.result))
	);
	const resultChangeId = $derived.by(() => {
		const op = parsedResult?.approval?.op;
		if (op?.op === 'change.merge' && op.id !== undefined) return op.id;
		if (typeof parsedResult?.merge === 'string') return parsedResult.merge;
		const raw = step.tool?.result;
		if (typeof raw !== 'string') return undefined;
		return (
			/"op"\s*:\s*"change\.merge"[^}]*"id"\s*:\s*"([^"]+)"/.exec(raw)?.[1] ??
			/"id"\s*:\s*"([^"]+)"[^}]*"op"\s*:\s*"change\.merge"/.exec(raw)?.[1] ??
			/"merge"\s*:\s*"([^"]+)"/.exec(raw)?.[1]
		);
	});
	const resultCommit = $derived(
		parsedResult?.approval?.head ?? parsedResult?.commit ?? parsedArgs?.commit
	);
	const held = $derived(studio?.approvals?.find((one) => one.id === id));
	let approvedChangeId = $state<string>();
	const isMerge = $derived(held?.op.op === 'change.merge' || approvedChangeId !== undefined || step.tool?.studio === 'merge');
	const matchedChange = $derived.by(() => {
		const sets = studio?.change_sets;
		if (sets === undefined) return undefined;
		const op = held?.op;
		if (op?.op === 'change.merge') return sets.find((c) => c.id === op.id);
		if (approvedChangeId !== undefined) return sets.find((c) => c.id === approvedChangeId);
		if (resultChangeId !== undefined) return sets.find((c) => c.id === resultChangeId);
		if (resultCommit !== undefined && step.tool?.studio === 'merge')
			return sets.find(
				(c) =>
					c.head.startsWith(resultCommit) ||
					(c.merge !== undefined && c.merge.state !== 'bounced' && c.merge.head.startsWith(resultCommit))
			);
		return undefined;
	});
	const change = $derived(held?.op.op === 'change.merge' ? matchedChange : undefined);
	const preview = $derived(change?.preview);
	type ActiveStudioPreview = Extract<StudioPreview, { readonly status: 'active' }>;
	let previewModal = $state<
		{ readonly status: 'closed' } | { readonly status: 'open'; readonly data: ActiveStudioPreview }
	>({ status: 'closed' });
	type ApprovalPhase =
		| { readonly status: 'pending' }
		| { readonly status: 'submitting' }
		| { readonly status: 'action_failed'; readonly error: string }
		| { readonly status: 'rejected' }
		| { readonly status: 'approved_applying' }
		| { readonly status: 'merged' }
		| { readonly status: 'merge_failed'; readonly error: string };
	let phase = $state<ApprovalPhase>({ status: 'pending' });
	const decided = $derived(
		phase.status === 'rejected' ||
			phase.status === 'approved_applying' ||
			phase.status === 'merged' ||
			phase.status === 'merge_failed'
	);
	const busy = $derived(phase.status === 'submitting');
	const showPreview = Effect.fn('StudioApproval.preview')(function* () {
		const request = held;
		if (request?.op.op !== 'change.merge' || phase.status === 'submitting') return;
		const changeId = request.op.id;
		phase = { status: 'submitting' };
		yield* Effect.gen(function* () {
			const found =
				preview?.status === 'active' && !preview.stale
					? preview
					: (yield* api.studio_run({ op: 'preview', id: changeId })).change_sets?.find(
							(c) => c.id === changeId
						)?.preview;
			if (found?.status !== 'active' || found.stale || found.commit !== request.head) {
				phase = {
					status: 'action_failed',
					error: t('This request has no current preview. Ask for a new merge request.')
				};
				return;
			}
			previewModal = { status: 'open', data: found };
			phase = { status: 'pending' };
		}).pipe(
			Effect.catch((cause) =>
				Effect.sync(() => {
					phase = { status: 'action_failed', error: cause.message };
				})
			),
			Effect.ensuring(
				Effect.sync(() => {
					if (phase.status === 'submitting') phase = { status: 'pending' };
				})
			)
		);
	});
	// the checkpoint's time from Studio's own record, in the workspace's zone: never the agent's wording of it
	const when = (at: string) =>
		date_time(at, undefined, zone === undefined ? {} : { timeZone: zone });
	const draft = $derived(
		held?.op.op === 'change.merge' && held.head !== undefined
			? studio?.builds?.find((b) => b.commit === held.head)?.message
			: undefined
	);
	// what its migrations did on a fresh copy of live: the rows, the downtime, what a rollback would lose
	const impact = $derived.by(() => {
		const op = held?.op;
		return op?.op === 'change.merge'
			? studio?.change_sets?.find((c) => c.id === op.id)?.preview?.impact
			: undefined;
	});
	const checkpoint = $derived.by(() => {
		const op = held?.op;
		return op?.op === 'rollback'
			? studio?.releases.find((r) => r.commit === op.commit)
			: undefined;
	});
	const checkpointAt = $derived(
		checkpoint === undefined
			? undefined
			: checkpoint.restore.state === 'restorable' || checkpoint.restore.state === 'discards'
				? checkpoint.restore.at
				: checkpoint.at
	);
	const short_summary = $derived(summary === undefined || summary === null ? '' : summary.length <= 240 ? summary : `${summary.slice(0, 240).replace(/\s+\S*$/, '')}…`);
	const destructive = $derived([...new Set(held?.destructive ?? [])]);
	const impact_details = $derived(impact === undefined ? [] : impact_lines(impact, t));
	const destructiveStep = (stepId: string): string => {
		const object = step_name(stepId);
		if (stepId.includes(':column:')) return t('Drops column {object}').replace('{object}', object);
		if (stepId.includes(':table:')) return t('Drops table {object}').replace('{object}', object);
		if (stepId.includes(':')) return t('Rebuilds {object}').replace('{object}', object);
		return object;
	};
	const data_details = $derived([
		...new Set(impact === undefined ? destructive.map(destructiveStep) : impact_details.slice(0, -2))
	]);
	const settlePhase = (found: StudioChangeSet | undefined): ApprovalPhase => {
		if (found?.state === 'merged') return { status: 'merged' };
		if (found?.merge?.state === 'failed') return { status: 'merge_failed', error: found.merge.error };
		if (found?.merge?.state === 'bounced') return { status: 'merge_failed', error: found.merge.message };
		return { status: 'approved_applying' };
	};
	// The same Studio view serves a new approval, an already-running merge and its eventual result.
	watch(
		[() => isMerge, () => held, () => matchedChange, () => phase.status] as const,
		([merge, activeHeld, found, status]) => {
			if (!merge) return;
			if (status === 'merged' || status === 'merge_failed' || status === 'rejected') return;
			if (
				(status === 'pending' || status === 'action_failed') &&
				activeHeld === undefined &&
				(found?.merge !== undefined || found?.state === 'merged')
			) {
				phase = settlePhase(found);
			} else if (status === 'approved_applying') {
				const next = settlePhase(found);
				if (next.status !== 'approved_applying') phase = next;
			}
		}
	);
	const decide = (kind: 'approved' | 'rejected') =>
		Effect.suspend(() => {
			if (id === undefined || phase.status === 'submitting') return Effect.void;
			phase = { status: 'submitting' };
			const op = held?.op;
			return api.studio_run({ op: 'approval.decide', id, kind }).pipe(
				Effect.match({
					onFailure: (cause) => {
						phase = { status: 'action_failed', error: cause.message };
					},
					onSuccess: (view) => {
						if (kind === 'rejected') {
							phase = { status: 'rejected' };
							return;
						}
						if (op?.op === 'change.merge') {
							approvedChangeId = op.id;
							phase = settlePhase(view.change_sets?.find((c) => c.id === op.id));
						} else {
							phase = { status: 'merged' };
						}
					}
				}),
				Effect.ensuring(
					Effect.sync(() => {
						if (phase.status === 'submitting') phase = { status: 'pending' };
					})
				)
			);
		});
</script>

{#if held !== undefined || decided}
	<section class="flex min-h-0 flex-col overflow-hidden rounded-md border border-border/70 bg-background" style="max-height: min(32rem, 60dvh)" data-approval={id} aria-label={t('Workspace update')}>
		<p class="shrink-0 px-3 pt-3 pb-2 text-sm font-medium">
			{t(decided ? 'Workspace update' : step.tool?.studio === 'rollback' ? 'Restore this version?' : 'Apply these changes?')}
		</p>
		<Scroll name={t('Change details')} axis="both" fade={false} class="min-h-0 flex-initial space-y-3 overflow-y-auto overscroll-contain px-3 pb-3 text-sm">
			{#if summary !== undefined && summary !== null && summary !== ''}
				{#if summary.length > 240}
					<details class="group/summary" data-role="summary">
						<summary class="block cursor-pointer list-none rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
							<p class="mb-1 whitespace-pre-wrap wrap-anywhere group-open/summary:hidden">{short_summary}</p>
							<span class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
								<Icon name="lucide:chevron-right" class="size-3.5 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/summary:rotate-90 motion-reduce:transition-none" />
								<span class="group-open/summary:hidden">{t('Read more')}</span>
								<span class="hidden group-open/summary:inline">{t('Change summary')}</span>
							</span>
						</summary>
						<p class="mt-1 whitespace-pre-wrap wrap-anywhere">{summary}</p>
					</details>
				{:else}<p class="whitespace-pre-wrap wrap-anywhere" data-role="summary">{summary}</p>{/if}
			{/if}
			{#if checkpoint !== undefined && checkpointAt !== undefined}
				<p class="text-xs text-muted-foreground">
					{t('Restore to')} <time datetime={checkpointAt}>{when(checkpointAt)}</time> — {checkpoint.message}
				</p>
			{/if}
			{#if destructive.length > 0}
				<Alert.Root variant="warning" size="sm" data-role="warning">
					<Icon name="lucide:triangle-alert" class="size-4" />
					<Alert.Description>{t('Some stored data will be removed or changed. Review the data changes before applying.')}</Alert.Description>
				</Alert.Root>
			{/if}
			{#if checkpoint?.restore.state === 'discards'}
				<p class="text-sm text-destructive" role="alert">
					{t('Data written after {when} will be discarded.').replace('{when}', when(checkpoint.restore.since))}
				</p>
			{:else if checkpoint !== undefined}
				<p class="text-xs text-muted-foreground">{t('Your current data will be kept.')}</p>
			{/if}
			{#if data_details.length > 0 || (draft !== undefined && draft !== summary)}
				<details class="group/impact" data-role="impact">
					<summary class="inline-flex cursor-pointer list-none items-center gap-1 rounded-sm text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
						<Icon name="lucide:chevron-right" class="size-3.5 shrink-0 transition-transform duration-[var(--motion-base)] ease-spring-snappy group-open/impact:rotate-90 motion-reduce:transition-none" />
						{t('Review data changes and version')}
					</summary>
					<div class="mt-2 space-y-2 pl-4.5 text-xs text-muted-foreground">
						{#if draft !== undefined && draft !== summary}<p>{t('Version')}: {draft}</p>{/if}
						{#if data_details.length > 0}<ul class="list-disc space-y-1 pl-4 break-words">{#each data_details as line, index (index)}<li>{line}</li>{/each}</ul>{/if}
					</div>
				</details>
			{/if}
			{#if impact_details.length > 0}
				<ul class="grid gap-1 rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground" data-role="facts">
					<li class="flex items-start gap-2"><Icon name="lucide:timer" class="mt-px size-3.5 shrink-0" />{impact_details.at(-2)}</li>
					<li class="flex items-start gap-2"><Icon name="lucide:history" class="mt-px size-3.5 shrink-0" />{impact_details.at(-1)}</li>
				</ul>
			{:else if !decided && held !== undefined}
				<p class="text-xs text-muted-foreground">{t('This updates the workspace for everyone.')}</p>
			{/if}
		</Scroll>
		<div class="shrink-0 border-t border-border/60 px-3 py-2.5">
			{#if phase.status === 'approved_applying' || phase.status === 'merged' || phase.status === 'merge_failed'}
				<Inline gap="sm" align="center" class="min-h-8 text-sm" role="status" data-outcome>
					<Icon name={phase.status === 'merge_failed' ? 'lucide:circle-alert' : phase.status === 'approved_applying' ? 'lucide:loader-circle' : 'lucide:circle-check'} class="size-4 shrink-0 {phase.status === 'approved_applying' ? 'animate-spin motion-reduce:animate-none' : ''}" />
					{#if phase.status === 'merge_failed'}
						<span class="min-w-0 whitespace-normal text-destructive">{t('The update failed:')} {phase.error}</span>
					{:else if phase.status === 'merged'}
						<span class="min-w-0 whitespace-normal">{t('Changes applied.')}</span>
						<Button variant="outline" class="shrink-0" onclick={() => location.reload()} data-view-live>{t('View workspace')}</Button>
					{:else}<span class="min-w-0 whitespace-normal">{t('Applying changes… You can keep using the app.')}</span>{/if}
				</Inline>
			{:else if phase.status === 'rejected'}
				<p class="flex min-h-8 items-center text-sm text-muted-foreground" role="status">{t('Changes rejected.')}</p>
			{:else if held !== undefined}
				<Inline gap="xs" align="center">
					{#if held.op.op === 'change.merge'}<Button variant="outline" disabled={busy} onclick={() => fork(showPreview())}>{t('Preview')}</Button>{/if}
					<Button disabled={busy} onclick={() => fork(decide('approved'))}>{t(busy ? 'Working…' : step.tool?.studio === 'rollback' ? 'Restore version' : 'Merge')}</Button>
					<Button variant="ghost" disabled={busy} onclick={() => fork(decide('rejected'))}>{t(held.op.op === 'change.merge' ? 'Deny' : 'Cancel')}</Button>
				</Inline>
			{/if}
			{#if phase.status === 'action_failed'}<p class="mt-2 text-sm text-destructive" role="alert">{phase.error}</p>{/if}
		</div>
	</section>
{/if}

{#if previewModal.status === 'open' && held !== undefined}
	<PreviewFrame src={previewModal.data.url} version={previewModal.data.artifact} label={change?.title}
		{t}
		bind:expanded={
			() => previewModal.status === 'open',
			(open) => {
				if (!open) previewModal = { status: 'closed' };
			}
		}
		on_close={() => (previewModal = { status: 'closed' })} />
{/if}
