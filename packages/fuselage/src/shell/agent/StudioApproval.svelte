<!--
	One bounded card per held update: a short summary, disclosed data/version details, visible data-loss warnings and
	fixed decision controls. The native approval still runs once as the requestor and follows the real merge outcome.
-->
<script lang="ts">
	import { Effect } from 'effect';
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
	import Chevron from './Chevron.svelte';
	import { object_of, parse_json, text_of } from './json.ts';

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

	type Phase =
		| { readonly status: 'pending' }
		| { readonly status: 'submitting' }
		| { readonly status: 'action_failed'; readonly error: string }
		| { readonly status: 'rejected' }
		/** Approved: the merge of `change` runs. */
		| { readonly status: 'applying'; readonly change: string | undefined }
		| { readonly status: 'merged' }
		| { readonly status: 'merge_failed'; readonly error: string };
	let phase = $state.raw<Phase>({ status: 'pending' });
	let previewed = $state.raw<Extract<StudioPreview, { readonly status: 'active' }> | null>(null);

	const asked = $derived(object_of(parse_json(step.tool?.args)));
	const summary = $derived(text_of(asked['summary']));
	const held = $derived(studio?.approvals?.find((one) => one.id === step.tool?.approval));
	/** The change the held request would merge. */
	const merging = $derived(held?.op.op === 'change.merge' ? held.op.id : undefined);
	/** Read from the result's text: a clipped one does not parse. */
	const CHANGE = [
		/"op"\s*:\s*"change\.merge"[^}]*"id"\s*:\s*"([^"]+)"/,
		/"id"\s*:\s*"([^"]+)"[^}]*"op"\s*:\s*"change\.merge"/,
		/"merge"\s*:\s*"([^"]+)"/
	];
	const found = $derived.by(() => {
		const sets = studio?.change_sets ?? [],
			raw = step.tool?.result ?? '';
		const id =
			merging ??
			(phase.status === 'applying' ? phase.change : undefined) ??
			CHANGE.map((change) => change.exec(raw)?.[1]).find((named) => named !== undefined);
		if (id !== undefined) return sets.find((one) => one.id === id);
		if (step.tool?.studio !== 'merge') return undefined;
		const result = object_of(parse_json(raw));
		const commit =
			text_of(object_of(result['approval'])['head']) ||
			text_of(result['commit']) ||
			text_of(asked['commit']);
		if (commit === '') return undefined;
		return sets.find(
			({ head, merge }) =>
				head.startsWith(commit) ||
				(merge !== undefined && merge.state !== 'bounced' && merge.head.startsWith(commit))
		);
	});
	const settled = (change: StudioChangeSet | undefined, id = change?.id): Phase => {
		if (change?.state === 'merged') return { status: 'merged' };
		if (change?.merge?.state === 'failed')
			return { status: 'merge_failed', error: change.merge.error };
		if (change?.merge?.state === 'bounced')
			return { status: 'merge_failed', error: change.merge.message };
		return { status: 'applying', change: id };
	};
	// the same Studio view serves a new approval, an already-running merge and its eventual result
	watch(
		[() => held, () => found, () => phase.status] as const,
		([request, change, status]) => {
			const resumed =
				(status === 'pending' || status === 'action_failed') &&
				request === undefined &&
				step.tool?.studio === 'merge' &&
				(change?.merge !== undefined || change?.state === 'merged');
			if (!resumed && status !== 'applying') return;
			const next = settled(change);
			if (next.status !== status) phase = next;
		}
	);

	/** One act on the request at a time; interrupted, it waits again. */
	const act = Effect.fnUntraced(function* (
		work: Effect.Effect<Phase, { readonly message: string }>
	) {
		if (phase.status === 'submitting') return;
		phase = { status: 'submitting' };
		phase = yield* work.pipe(
			Effect.catch(({ message }) =>
				Effect.succeed<Phase>({ status: 'action_failed', error: message })
			),
			Effect.ensuring(
				Effect.sync(() => {
					phase = { status: 'pending' };
				})
			)
		);
	});
	const decide = (id: string, kind: 'approved' | 'rejected') => {
		const change = merging;
		return act(
			Effect.map(api.studio_run({ op: 'approval.decide', id, kind }), (view): Phase => {
				if (kind === 'rejected') return { status: 'rejected' };
				return change === undefined
					? { status: 'merged' }
					: settled(
							view.change_sets?.find((one) => one.id === change),
							change
						);
			})
		);
	};
	const preview = (id: string, head: string | undefined) => {
		const current = found?.preview;
		const read =
			current?.status === 'active' && !current.stale
				? Effect.succeed(current)
				: Effect.map(
						api.studio_run({ op: 'preview', id }),
						(view) => view.change_sets?.find((one) => one.id === id)?.preview
					);
		return act(
			Effect.map(read, (shown): Phase => {
				if (shown?.status !== 'active' || shown.stale || shown.commit !== head)
					return {
						status: 'action_failed',
						error: t('This request has no current preview. Ask for a new merge request.')
					};
				previewed = shown;
				return { status: 'pending' };
			})
		);
	};

	const decided = $derived(
		phase.status !== 'pending' && phase.status !== 'submitting' && phase.status !== 'action_failed'
	);
	const busy = $derived(phase.status === 'submitting');
	// the checkpoint's time from Studio's own record, in the workspace's zone: never the agent's wording of it
	const when = (at: string) =>
		date_time(at, undefined, zone === undefined ? {} : { timeZone: zone });
	const checkpoint = $derived.by(() => {
		const op = held?.op;
		if (op?.op !== 'rollback') return undefined;
		const release = studio?.releases.find((one) => one.commit === op.commit);
		if (release === undefined) return undefined;
		const { message, at, restore } = release;
		return {
			message,
			at: restore.state === 'restorable' || restore.state === 'discards' ? restore.at : at,
			discards_since: restore.state === 'discards' ? restore.since : undefined
		};
	});
	const version = $derived.by(() => {
		if (merging === undefined || held?.head === undefined) return undefined;
		const message = studio?.builds?.find((build) => build.commit === held.head)?.message;
		return message === summary ? undefined : message;
	});
	const destructive = $derived([...new Set(held?.destructive ?? [])]);
	const changes = (id: string): string => {
		const words = id.includes(':column:')
			? t('Drops column {object}')
			: id.includes(':table:')
				? t('Drops table {object}')
				: id.includes(':')
					? t('Rebuilds {object}')
					: '{object}';
		return words.replace('{object}', step_name(id));
	};
	/** What its migrations did on a fresh copy of live: each change to the data, then the downtime and what a rollback would lose. */
	const impact = $derived.by(() => {
		const measured = merging === undefined ? undefined : found?.preview?.impact;
		return measured === undefined ? [] : impact_lines(measured, t);
	});
	const data = $derived([
		...new Set(impact.length === 0 ? destructive.map(changes) : impact.slice(0, -2))
	]);

	const LONG = 240;
	const toggle =
		'cursor-pointer list-none rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden';
</script>

{#if held !== undefined || decided}
	<section
		class="flex min-h-0 flex-col overflow-hidden rounded-md border border-border/70 bg-background"
		style="max-height: min(32rem, 60dvh)"
		data-approval={step.tool?.approval}
		aria-label={t('Workspace update')}
	>
		<p class="shrink-0 px-3 pt-3 pb-2 text-sm font-medium">
			{t(
				decided
					? 'Workspace update'
					: step.tool?.studio === 'rollback'
						? 'Restore this version?'
						: 'Apply these changes?'
			)}
		</p>
		<Scroll
			name={t('Change details')}
			axis="both"
			fade={false}
			class="min-h-0 flex-initial space-y-3 overflow-y-auto overscroll-contain px-3 pb-3 text-sm"
		>
			{#if summary.length > LONG}
				<details class="group/summary" data-role="summary">
					<summary class="block {toggle}">
						<p class="mb-1 whitespace-pre-wrap wrap-anywhere group-open/summary:hidden">
							{summary.slice(0, LONG).replace(/\s+\S*$/, '')}…
						</p>
						<span
							class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
						>
							<Chevron class="size-3.5" />
							<span class="group-open/summary:hidden">{t('Read more')}</span>
							<span class="hidden group-open/summary:inline">{t('Change summary')}</span>
						</span>
					</summary>
					<p class="mt-1 whitespace-pre-wrap wrap-anywhere">{summary}</p>
				</details>
			{:else if summary !== ''}
				<p class="whitespace-pre-wrap wrap-anywhere" data-role="summary">{summary}</p>
			{/if}
			{#if checkpoint !== undefined}
				<p class="text-xs text-muted-foreground">
					{t('Restore to')} <time datetime={checkpoint.at}>{when(checkpoint.at)}</time> — {checkpoint.message}
				</p>
			{/if}
			{#if destructive.length > 0}
				<Alert.Root variant="warning" size="sm" data-role="warning">
					<Icon name="lucide:triangle-alert" class="size-4" />
					<Alert.Description
						>{t(
							'Some stored data will be removed or changed. Review the data changes before applying.'
						)}</Alert.Description
					>
				</Alert.Root>
			{/if}
			{#if checkpoint?.discards_since !== undefined}
				<p class="text-sm text-destructive" role="alert">
					{t('Data written after {when} will be discarded.').replace(
						'{when}',
						when(checkpoint.discards_since)
					)}
				</p>
			{:else if checkpoint !== undefined}
				<p class="text-xs text-muted-foreground">{t('Your current data will be kept.')}</p>
			{/if}
			{#if data.length > 0 || version !== undefined}
				<details data-role="impact">
					<summary
						class="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground {toggle}"
					>
						<Chevron class="size-3.5" />
						{t('Review data changes and version')}
					</summary>
					<div class="mt-2 space-y-2 pl-4.5 text-xs text-muted-foreground">
						{#if version !== undefined}<p>{t('Version')}: {version}</p>{/if}
						{#if data.length > 0}<ul class="list-disc space-y-1 pl-4 break-words">
								{#each data as line (line)}<li>{line}</li>{/each}
							</ul>{/if}
					</div>
				</details>
			{/if}
			{#if impact.length > 0}
				<ul
					class="grid gap-1 rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground"
					data-role="facts"
				>
					{#each impact.slice(-2) as fact, i (i)}
						<li class="flex items-start gap-2">
							<Icon
								name={i === 0 ? 'lucide:timer' : 'lucide:history'}
								class="mt-px size-3.5 shrink-0"
							/>{fact}
						</li>
					{/each}
				</ul>
			{:else if !decided}
				<p class="text-xs text-muted-foreground">
					{t('This updates the workspace for everyone.')}
				</p>
			{/if}
		</Scroll>
		<div class="shrink-0 border-t border-border/60 px-3 py-2.5">
			{#if phase.status === 'rejected'}
				<p class="flex min-h-8 items-center text-sm text-muted-foreground" role="status">
					{t('Changes rejected.')}
				</p>
			{:else if decided}
				<Inline gap="sm" align="center" class="min-h-8 text-sm" role="status" data-outcome>
					{#if phase.status === 'merge_failed'}
						<Icon name="lucide:circle-alert" class="size-4 shrink-0" />
						<span class="min-w-0 whitespace-normal text-destructive"
							>{t('The update failed:')} {phase.error}</span
						>
					{:else if phase.status === 'merged'}
						<Icon name="lucide:circle-check" class="size-4 shrink-0" />
						<span class="min-w-0 whitespace-normal">{t('Changes applied.')}</span>
						<Button
							variant="outline"
							class="shrink-0"
							onclick={() => location.reload()}
							data-view-live>{t('View workspace')}</Button
						>
					{:else}
						<Icon
							name="lucide:loader-circle"
							class="size-4 shrink-0 animate-spin motion-reduce:animate-none"
						/>
						<span class="min-w-0 whitespace-normal"
							>{t('Applying changes… You can keep using the app.')}</span
						>
					{/if}
				</Inline>
			{:else if held !== undefined}
				{@const { id, head } = held}
				<Inline gap="xs" align="center">
					{#if merging !== undefined}
						{@const change = merging}
						<Button
							variant="outline"
							disabled={busy}
							onclick={() => fork(preview(change, head))}>{t('Preview')}</Button
						>{/if}
					<Button disabled={busy} onclick={() => fork(decide(id, 'approved'))}
						>{t(
							busy
								? 'Working…'
								: step.tool?.studio === 'rollback'
									? 'Restore version'
									: 'Merge'
						)}</Button
					>
					<Button variant="ghost" disabled={busy} onclick={() => fork(decide(id, 'rejected'))}
						>{t(merging !== undefined ? 'Deny' : 'Cancel')}</Button
					>
				</Inline>
			{/if}
			{#if phase.status === 'action_failed'}<p
					class="mt-2 text-sm text-destructive"
					role="alert"
				>
					{phase.error}
				</p>{/if}
		</div>
	</section>
{/if}

{#if previewed !== null && held !== undefined}
	<PreviewFrame
		src={previewed.url}
		version={previewed.artifact}
		label={found?.title}
		{t}
		bind:expanded={
			() => true,
			(open) => {
				if (!open) previewed = null;
			}
		}
		on_close={() => (previewed = null)}
	/>
{/if}
