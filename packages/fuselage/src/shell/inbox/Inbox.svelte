<!--
	The inbox, in two tabs of ui's `Table`: Ongoing holds the open requests the viewer may decide (a superseder's Approve
	supersedes) or made, and Completed the closed requests they made or decided. Decisions are `fuselage.approvals.decide`;
	the host decides eligibility. Opening a request shows its committed record or native create proposal; saving that
	record resubmits a request that asks for changes. A request holding many rows of its model ("Import · 60 Person-days")
	opens as itself (`?request=<id>`): its steps, every row it holds and the decision that takes them all, which closes
	it. Notices are the bell's (`Bell.svelte`), not listed here a second time.
-->
<script lang="ts">
	import { observe, observe_once, fork } from '@norbital-ai/ui/effect';
	import { Effect } from 'effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		ApprovalPanel,
		Button,
		Dialog,
		EmptyState,
		Picker,
		Sheet,
		Table,
		TableSkeleton,
		Tabs,
		Textarea,
		heldRows,
		label,
		moveText,
		notify_outcome,
		open_record,
		requestTitle,
		singular,
		type UiContext
	} from '@norbital-ai/ui';
	import type { InboxRequest } from './data.ts';
	import { INBOX_READ, InboxReadAnswer } from '../api-types.ts';
	import { humanise_word } from '../i18n.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { PersonalApprovalsSubRoute } from '../nav.ts';
	import type { Act } from '../Acts.svelte';
	import Acts from '../Acts.svelte';
	import SystemPage from '../SystemPage.svelte';
	import approvalsBanner from '../assets/banners/approvals.jpg';

	/**
	 * `on_count`: the requests the viewer may decide, as it changes: the sidebar's badge.
	 * `sub`: canonical `/personal/approvals/{ongoing,completed}` or `/personal/approvals/<request-id>`.
	 */
	let {
		ctx,
		fuselage,
		t,
		sub,
		on_navigate,
		on_count
	}: {
		ctx: UiContext;
		fuselage: ShellFuselage;
		t: (key: string) => string;
		sub: PersonalApprovalsSubRoute;
		on_navigate: (href: string, replace?: boolean) => void;
		on_count?: (n: number) => void;
	} = $props();

	const request = $derived(sub.kind === 'request' ? sub.id : null);
	let lastTab = $state<'ongoing' | 'completed'>('ongoing');
	watch(
		() => sub,
		(next) => {
			if (next.kind === 'ongoing' || next.kind === 'completed') lastTab = next.kind;
		}
	);
	const activeTab = $derived(
		sub.kind === 'completed' ? 'completed' : sub.kind === 'ongoing' ? 'ongoing' : lastTab
	);
	const on_request = (id: string | null) =>
		on_navigate(
			id === null
				? `/personal/approvals/${lastTab}`
				: `/personal/approvals/${encodeURIComponent(id)}`
		);

	// svelte-ignore state_referenced_locally
	const inbox = observe(() => fuselage.observe({ read: INBOX_READ }, InboxReadAnswer));
	const requests = $derived(inbox.current?.requests ?? null);
	const opened = observe_once(() => (request === null ? null : fuselage.approvals.get(request)));
	const openedTitle = $derived(
		opened.current === undefined || opened.current === null
			? t('Approvals')
			: (requestTitle(
					fuselage,
					opened.current.model,
					opened.current.action,
					heldRows(opened.current).length
				) ??
					opened.current.label ??
					singular(fuselage, opened.current.model))
	);
	type Decision = InboxRequest['moves'][number];
	type DecisionFlow =
		| { readonly status: 'idle'; readonly error: string | null }
		| { readonly status: 'submitting' }
		| {
				readonly status: 'prompt';
				readonly request: InboxRequest;
				readonly move: Decision;
				readonly reason: string;
				readonly error: string | null;
		  }
		| {
				readonly status: 'prompt_submitting';
				readonly request: InboxRequest;
				readonly move: Decision;
				readonly reason: string;
		  };
	let flow = $state<DecisionFlow>({ status: 'idle', error: null });
	const busy = $derived(flow.status === 'submitting' || flow.status === 'prompt_submitting');
	const promptOpen = $derived(flow.status === 'prompt' || flow.status === 'prompt_submitting');
	const pageError = $derived(flow.status === 'idle' ? flow.error : null);
	const reasonId = $props.id();
	const LABEL: { readonly [D in Decision['decision']]: string } = {
		approve: 'Approve',
		reject: 'Reject',
		request_changes: 'Request changes',
		withdraw: 'Withdraw'
	};
	const CLOSED: { readonly [S in InboxRequest['status']]: string } = {
		Pending: 'Pending',
		ChangesRequested: 'Changes requested',
		Approved: 'Approved',
		Rejected: 'Rejected',
		Superseded: 'Superseded',
		Withdrawn: 'Withdrawn'
	};
	const ORDER: readonly Decision['decision'][] = [
		'approve',
		'reject',
		'request_changes',
		'withdraw'
	];
	const decide = Effect.fn('Inbox.decide')(function* (
		r: InboxRequest,
		move: Decision,
		note: string = ''
	) {
		if (busy || (move.reason === 'required' && note.trim() === '')) return;
		const fromPrompt = flow.status === 'prompt';
		flow = fromPrompt
			? { status: 'prompt_submitting', request: r, move, reason: note }
			: { status: 'submitting' };
		yield* Effect.gen(function* () {
			const result = yield* Effect.result(
				fuselage.approvals.decide(r.id, {
					revision: r.revision,
					decision: move.decision,
					...(note.trim() ? { reason: note.trim() } : {})
				})
			);
			if (result._tag === 'Success') {
				const left =
					result.success.kind === 'committed' && result.success.output.skipped.length > 0;
				flow = {
					status: 'idle',
					error: left
						? t('Some records were left as they are. The request says which and why.')
						: null
				};
				return;
			}
			const error =
				result.failure._tag === 'ActRefused'
					? t(result.failure.message)
					: result.failure._tag === 'ActConflict'
						? t('This request changed. Review it again before deciding.')
						: t('The outcome is unknown; refresh to see it.');
			flow = fromPrompt
				? { status: 'prompt', request: r, move, reason: note, error }
				: { status: 'idle', error };
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					if (flow.status === 'submitting') flow = { status: 'idle', error: null };
					else if (flow.status === 'prompt_submitting')
						flow = {
							status: 'prompt',
							request: flow.request,
							move: flow.move,
							reason: flow.reason,
							error: null
						};
				})
			)
		);
	});
	const choose = (request: InboxRequest, move: Decision) => {
		if (busy) return;
		if (move.reason === 'required') {
			flow = { status: 'prompt', request, move, reason: '', error: null };
		} else fork(decide(request, move));
	};
	const keepWhileBusy = (event: Event) => {
		if (busy) event.preventDefault();
	};
	// The host's decisions for this viewer; Approve is the primary action.
	const decisions = (r: InboxRequest): Act[] =>
		ORDER.flatMap((d) => r.moves.filter((m) => m.decision === d)).map((move) => ({
			label: t(LABEL[move.decision]),
			run: () => choose(r, move),
			variant: move.decision === 'approve' ? 'default' : 'outline'
		}));

	// the model's catalog label and the action as a verb (`create` → `Create`); `model` stays the key open_record needs
	const verb = (a: string) => {
		const s = t(a);
		return s !== a ? s : humanise_word(a);
	};
	const requestRows = $derived(
		(requests ?? []).map((r) => {
			const stepName = r.steps[r.step]?.name;
			return {
				...r,
				named: requestTitle(fuselage, r.model, r.action, r.rows),
				of: label(fuselage, r.model),
				verb: verb(r.action),
				// an automation asks under its run's id
				by: r.by.startsWith('system:') ? t('Automation') : r.by,
				progress:
					r.status === 'ChangesRequested'
						? t(
								r.mine
									? 'Changes requested · Your changes are needed'
									: r.canDecide || r.canSupersede
										? 'Changes requested · The requester can no longer make them'
										: 'Changes requested · Awaiting the requester'
							)
						: r.status === 'Pending'
							? t('Pending · {name} (step {step} of {total})')
									.replace('{name}', stepName ? fuselage.t(stepName) : '')
									.replace('{step}', String(r.step + 1))
									.replace('{total}', String(r.steps.length))
							: t(CLOSED[r.status])
			};
		})
	);

	type RequestRow = (typeof requestRows)[number];
	const undecided = (r: RequestRow) => r.status === 'Pending' || r.status === 'ChangesRequested';
	const ongoing = $derived(requestRows.filter(undecided));
	const completed = $derived(requestRows.filter((r) => !undecided(r)));

	const waiting = $derived(requests === null ? null : requests.filter((r) => r.canDecide).length);
	watch(
		() => waiting,
		(n) => {
			if (n !== null) on_count?.(n);
		}
	);
</script>

<!-- which record: the label its request left (a held delete or a rolled-back create has no row to read), else its own
     label through the reviewer's read grant, never an id -->
{#snippet record_({ row }: { row: RequestRow; value: unknown })}
	{#if row.named !== null}<span data-held-rows={row.rows}
			>{row.summary ? `${row.named} · ${row.summary}` : row.named}</span
		>
	{:else if row.label !== null}<span>{row.label}</span>
	{:else if row.action === 'create'}<span>{t('New')} {singular(fuselage, row.model)}</span>
	{:else}<span class="[&_[data-readonly]]:text-xs"
			><Picker {ctx} of={row.model} value={row.record} on_change={() => {}} readonly /></span
		>{/if}
{/snippet}
{#snippet decide_({ row }: { row: InboxRequest; value: unknown })}<Acts
		acts={decisions(row)}
		more={t('More actions')}
	/>{/snippet}
{#snippet ongoingTab()}
	<Table
		{ctx}
		of={ongoing}
		key="approvals"
		toolbar={{ title: t('Ongoing'), export: true }}
		on_open={(r) =>
			r.named === null ? open_record(r.model, r.record, { approval: r.id }) : on_request(r.id)}
		columns={[
			{ field: 'record', label: t('Record'), cell: record_ },
			{ field: 'of', label: t('Record type') },
			{ field: 'verb', label: t('Action') },
			{ field: 'progress', label: t('Status') },
			{ field: 'by', label: t('Requested by') },
			{ field: 'at', label: t('When'), kind: { kind: 'instant' } },
			{ field: 'id', label: t('Actions'), hide: 'narrow', cell: decide_ }
		]}
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="shield"
				title={completed.length > 0 ? t('No ongoing approvals') : t('No approvals yet')}
				hint={t('Requests you make and requests awaiting your decision appear here.')}
			/>
		{/snippet}
	</Table>
{/snippet}
<!-- a closed request takes no decision: no Actions column -->
{#snippet completedTab()}
	<Table
		{ctx}
		of={completed}
		key="approvals_completed"
		toolbar={{ title: t('Completed'), export: true }}
		on_open={(r) =>
			r.named === null ? open_record(r.model, r.record, { approval: r.id }) : on_request(r.id)}
		columns={[
			{ field: 'record', label: t('Record'), cell: record_ },
			{ field: 'of', label: t('Record type') },
			{ field: 'verb', label: t('Action') },
			{ field: 'progress', label: t('Status') },
			{ field: 'by', label: t('Requested by') },
			{ field: 'at', label: t('When'), kind: { kind: 'instant' } }
		]}
	>
		{#snippet empty()}
			<EmptyState
				variant="inset"
				icon="shield"
				title={t('No completed approvals')}
				hint={t('Requests that were approved, rejected or withdrawn appear here.')}
			/>
		{/snippet}
	</Table>
{/snippet}

<SystemPage
	name="inbox"
	title={t('Approvals')}
	icon="concept:approvals"
	banner={approvalsBanner}
	description={t('Requests awaiting your decision and requests you made.')}
	error={pageError ?? inbox.error?.message ?? null}
	bounded
>
	{#if requests === null}
		<TableSkeleton />
	{:else}
		<Tabs
			class="min-h-0 flex-1"
			value={activeTab}
			on_value_change={(next) => {
				if (next === 'ongoing' || next === 'completed') on_navigate(`/personal/approvals/${next}`);
			}}
			tabs={[
				{
					name: 'ongoing',
					title: t('Ongoing'),
					icon: 'lucide:hourglass',
					...(ongoing.length > 0 ? { count: ongoing.length } : {}),
					body: ongoingTab
				},
				{
					name: 'completed',
					title: t('Completed'),
					icon: 'lucide:circle-check',
					body: completedTab
				}
			]}
		/>
	{/if}
</SystemPage>

{#if request !== null}
	<Sheet
		open
		title={openedTitle}
		memory="approval-request"
		on_open_change={(open) => {
			if (!open) on_request(null);
		}}
	>
		{#if opened.error}<p role="alert" class="text-sm text-destructive">{opened.error.message}</p>
		{:else if opened.current === null}<EmptyState
				icon="shield"
				title={t('Not found or no access')}
			/>
		{:else if opened.current !== undefined}<ApprovalPanel
				{ctx}
				requests={[opened.current]}
				on_outcome={(outcome, decision) => {
					// a decision ends the reviewer's task on this request: its sheet closes, saying what was decided
					if (outcome.kind !== 'committed') return void fork(opened.refetch());
					notify_outcome(fuselage, outcome, moveText(fuselage, decision));
					on_request(null);
				}}
			/>{/if}
	</Sheet>
{/if}

<Dialog.Root
	open={promptOpen}
	on_open_change={(open) => {
		if (!open && flow.status === 'prompt') flow = { status: 'idle', error: null };
	}}
>
	<Dialog.Content
		class={busy ? 'max-w-md [&>button]:hidden' : 'max-w-md'}
		aria-busy={busy}
		on_escape_keydown={keepWhileBusy}
		on_interact_outside={keepWhileBusy}
	>
		{#if flow.status === 'prompt' || flow.status === 'prompt_submitting'}
			{@const active = flow}
			<Dialog.Header>
				<Dialog.Title>{t(LABEL[active.move.decision])}</Dialog.Title>
				<Dialog.Description>{t('Add a reason for this decision.')}</Dialog.Description>
			</Dialog.Header>
			<form
				class="flex flex-col gap-3"
				onsubmit={(event) => {
					event.preventDefault();
					if (flow.status === 'prompt') fork(decide(flow.request, flow.move, flow.reason));
				}}
			>
				<div class="flex flex-col gap-1.5">
					<label for={reasonId} class="text-label">{t('Reason')}</label>
					<Textarea
						id={reasonId}
						rows={3}
						required
						disabled={busy}
						bind:value={
							() =>
								flow.status === 'prompt' || flow.status === 'prompt_submitting' ? flow.reason : '',
							(next) => {
								if (flow.status === 'prompt') flow = { ...flow, reason: next };
							}
						}
					/>
				</div>
				{#if active.status === 'prompt' && active.error !== null}<p
						role="alert"
						class="text-sm text-destructive"
					>
						{active.error}
					</p>{/if}
				<Dialog.Footer>
					<Button
						type="button"
						variant="ghost"
						disabled={busy}
						onclick={() => {
							flow = { status: 'idle', error: null };
						}}>{t('Cancel')}</Button
					>
					<Button type="submit" disabled={busy || active.reason.trim() === ''}
						>{t(LABEL[active.move.decision])}</Button
					>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
