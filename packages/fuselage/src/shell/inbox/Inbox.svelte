<!--
	The inbox: open requests the viewer may decide (a superseder's Approve supersedes),
	and their own requests that ask for changes, in ui's `Table`. Decisions are `fuselage.approvals.decide`; the host decides
	eligibility. Opening a request shows its committed record or native create proposal; saving that record resubmits a
	request that asks for changes. Notices are the bell's (`Bell.svelte`), not listed here a second time.
-->
<script lang="ts">
	import { observe, fork } from '@norbital-ai/ui/effect';
	import { Effect } from 'effect';
	import { watch } from '@norbital-ai/ui/behaviors';
	import {
		Button,
		Dialog,
		EmptyState,
		Picker,
		Table,
		TableSkeleton,
		Textarea,
		format,
		label,
		open_record,
		singular,
		type UiContext
	} from '@norbital-ai/ui';
	import type { InboxRequest } from './data.ts';
	import { InboxReadAnswer } from '../api-types.ts';
	import { humanise_word } from '../i18n.ts';
	import type { ShellFuselage } from '../runtime.ts';
	import type { Act } from '../Acts.svelte';
	import Acts from '../Acts.svelte';
	import SystemPage from '../SystemPage.svelte';
	import approvalsBanner from '../assets/banners/approvals.jpg';

	/** `on_count`: the requests the viewer may decide, as it changes: the sidebar's badge. */
	let {
		ctx,
		fuselage,
		t,
		on_count
	}: { ctx: UiContext; fuselage: ShellFuselage; t: (key: string) => string; on_count?: (n: number) => void } = $props();

	// svelte-ignore state_referenced_locally
	const inbox = observe(() =>
		fuselage.observe({
			read: { m: 'inbox', a: [{ requests: true }] }
		}, InboxReadAnswer)
	);
	const requests = $derived(inbox.current?.requests ?? null);
	let message = $state<string | null>(null);
	let chosen = $state<{ request: InboxRequest; move: Decision } | null>(null);
	let reason = $state('');
	let busy = $state(false);
	const reasonId = $props.id();
	type Decision = InboxRequest['moves'][number];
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
		busy = true;
		message = null;
		yield* Effect.gen(function* () {
			const result = yield* Effect.result(
				fuselage.approvals.decide(r.id, {
					decision: move.decision,
					...(note.trim() ? { reason: note.trim() } : {})
				})
			);
			message =
				result._tag === 'Success'
					? null
					: result.failure._tag === 'ActRefused'
						? t(result.failure.message)
						: result.failure._tag === 'ActConflict'
							? t('This request is no longer pending.')
							: t('The outcome is unknown; refresh to see it.');
			if (result._tag === 'Success') {
				chosen = null;
				reason = '';
			}
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					busy = false;
				})
			)
		);
	});
	const choose = (request: InboxRequest, move: Decision) => {
		if (busy) return;
		if (move.reason === 'required') {
			chosen = { request, move };
			reason = '';
			message = null;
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
		(requests ?? []).map((r) => ({
			...r,
			of: label(fuselage, r.model),
			verb: verb(r.action),
			progress:
				r.status === 'ChangesRequested'
					? t(
							r.mine
								? 'Changes requested · Your changes are needed'
								: 'Changes requested · Awaiting the requester'
						)
					: r.status === 'Pending'
						? t('Pending · {name} (step {step} of {total})')
								.replace('{name}', r.steps[r.step]?.name ?? '')
								.replace('{step}', String(r.step + 1))
								.replace('{total}', String(r.steps.length))
						: t(CLOSED[r.status])
		}))
	);

	const waiting = $derived(requests === null ? null : requests.filter((r) => r.canDecide).length);
	watch(
		() => waiting,
		(n) => {
			if (n !== null) on_count?.(n);
		}
	);

	const when = (v: unknown) =>
		typeof v === 'string' ? format({ kind: 'instant' }, v, { locale: fuselage.locale }) : '—';
</script>

{#snippet at({ value }: { row: object; value: unknown })}<time class="tabular-nums"
		>{when(value)}</time
	>{/snippet}
<!-- which record: the label its request left (a held delete or a rolled-back create has no row to read), else its own
     label through the reviewer's read grant, never an id -->
{#snippet record_({ row }: { row: InboxRequest; value: unknown })}
	{#if row.label !== null}<span>{row.label}</span>
	{:else if row.action === 'create'}<span>{t('New')} {singular(fuselage, row.model)}</span>
	{:else}<span class="[&_[data-readonly]]:text-xs"
			><Picker {ctx} of={row.model} value={row.record} on_change={() => {}} readonly /></span
		>{/if}
{/snippet}
{#snippet decide_({ row }: { row: InboxRequest; value: unknown })}<Acts
		acts={decisions(row)}
	/>{/snippet}

<SystemPage
	name="inbox"
	title={t('Approvals')}
	icon="concept:approvals"
	banner={approvalsBanner}
	description={t('Requests awaiting your decision and requests you made.')}
	error={message ?? inbox.error?.message ?? null}
>
	{#if requests === null}
		<TableSkeleton />
	{:else}
		<Table {ctx}
			of={requestRows}
			key="approvals"
			toolbar={{ title: t('All approvals'), export: true }}
			on_open={(r) => open_record(r.model, r.record)}
			columns={[
				{ field: 'record', label: t('Record'), cell: record_ },
				{ field: 'of', label: t('Record type') },
				{ field: 'verb', label: t('Action') },
				{ field: 'progress', label: t('Status') },
				{ field: 'by', label: t('Requested by') },
				{ field: 'at', label: t('When'), cell: at },
				{ field: 'id', label: t('Actions'), hide: 'narrow', cell: decide_ }
			]}
		>
			{#snippet empty()}
				<EmptyState
					variant="inset"
					icon="shield"
					title={t('No approvals yet')}
					hint={t('Requests you make and requests awaiting your decision appear here.')}
				/>
			{/snippet}
		</Table>
	{/if}
</SystemPage>

<Dialog.Root
	open={chosen !== null}
	on_open_change={(open) => {
		if (!open && !busy) chosen = null;
	}}
>
	<Dialog.Content
		class={busy ? 'max-w-md [&>button]:hidden' : 'max-w-md'}
		aria-busy={busy}
		on_escape_keydown={keepWhileBusy}
		on_interact_outside={keepWhileBusy}
	>
		{#if chosen !== null}
			<Dialog.Header>
				<Dialog.Title>{t(LABEL[chosen.move.decision])}</Dialog.Title>
				<Dialog.Description>{t('Add a reason for this decision.')}</Dialog.Description>
			</Dialog.Header>
			<form
				class="flex flex-col gap-3"
				onsubmit={(event) => {
					event.preventDefault();
					const current = chosen;
					if (current !== null) fork(decide(current.request, current.move, reason));
				}}
			>
				<div class="flex flex-col gap-1.5">
					<label for={reasonId} class="text-label">{t('Reason')}</label>
					<Textarea id={reasonId} rows={3} required disabled={busy} bind:value={reason} />
				</div>
				{#if message}<p role="alert" class="text-sm text-destructive">{message}</p>{/if}
				<Dialog.Footer>
					<Button
						type="button"
						variant="ghost"
						disabled={busy}
						onclick={() => {
							chosen = null;
						}}>{t('Cancel')}</Button
					>
					<Button type="submit" disabled={busy || reason.trim() === ''}
						>{t(LABEL[chosen.move.decision])}</Button
					>
				</Dialog.Footer>
			</form>
		{/if}
	</Dialog.Content>
</Dialog.Root>
