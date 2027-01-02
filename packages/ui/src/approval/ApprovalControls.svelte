<!--
@component
The approval decision buttons (`Approve`, `Reject`, `Request changes`, `Withdraw`) and two-step reason form for one
approval request; rejecting opens a confirmation modal detailing the exact rollback impact (including any in-flight
baseline rebase). Shared by `ApprovalPanel` and `RecordShell`'s footer.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import type { ApprovalDecision, ApprovalView, Outcome, UiContext } from '../client/contract.js';
	import { actOutcome, outcomeText } from '../actions/outcome.js';
	import { fuselage_of } from '../client/context.js';
	import Alert from '../primitives/alert/alert.svelte';
	import { Button } from '../primitives/button/index.js';
	import * as Dialog from '../primitives/dialog/index.js';
	import Icon from '../primitives/icon/iconify.svelte';
	import Spinner from '../primitives/spinner/spinner.svelte';
	import Textarea from '../primitives/textarea/textarea.svelte';
	import { fork } from '../effect/index.js';
	import { catalogText, label, msg } from '../text/messages.js';
	import { heldRows } from './row.js';
	import { canSubmitRejection, describeRejectionImpact } from './rejection.kernel.js';

	let {
		ctx,
		request,
		inline = false,
		on_outcome
	}: {
		ctx: UiContext;
		request: ApprovalView;
		inline?: boolean;
		on_outcome?: (outcome: Outcome, decision: ApprovalDecision) => void;
	} = $props();

	const fuselage = $derived(fuselage_of(ctx));
	const ids = $props.id();
	const held = $derived(heldRows(request).length);
	/** Sent back, and still to be approved: whoever asked can no longer answer (the engine's `UNANSWERABLE` moves). */
	const unanswerable = $derived(
		request.status === 'ChangesRequested' && request.moves.some((m) => m.decision === 'approve')
	);
	const rejectImpact = $derived(describeRejectionImpact(request));
	const childTotal = $derived(
		rejectImpact.childCounts.create +
			rejectImpact.childCounts.update +
			rejectImpact.childCounts.delete
	);
	type Move = ApprovalView['moves'][number];

	const DECISIONS = ['approve', 'reject', 'request_changes', 'withdraw'] as const;
	const DECISION_TEXT: Readonly<Record<Move['decision'], string>> = {
		approve: 'Approve',
		reject: 'Reject',
		request_changes: 'Request changes',
		withdraw: 'Withdraw'
	};
	const decisions = (v: ApprovalView) =>
		DECISIONS.flatMap((d) => v.moves.filter((m) => m.decision === d));
	const decisionText = (d: Move['decision']) =>
		catalogText(fuselage, `approval.decision.${d}`, DECISION_TEXT[d]);

	type Phase =
		| { readonly kind: 'idle' }
		| {
				readonly kind: 'confirming';
				readonly request: string;
				readonly revision: number;
				readonly move: Move;
				readonly reason: string;
		  }
		| {
				readonly kind: 'submitting';
				readonly request: string;
				readonly revision: number;
				readonly move: Move;
				readonly reason: string;
		  };

	let phase = $state<Phase>({ kind: 'idle' });
	let notice = $state<{
		readonly request: string;
		readonly text: string;
		readonly tone: 'status' | 'error';
	} | null>(null);

	const active = $derived(
		phase.kind !== 'idle' && phase.request === request.id && phase.revision === request.revision
			? phase
			: null
	);
	const rejecting = $derived(active !== null && active.move.decision === 'reject' ? active : null);
	const inlineActive = $derived(
		active !== null && active.move.decision !== 'reject' ? active : null
	);
	const busy = $derived(phase.kind === 'submitting');
	const currentNotice = $derived(notice !== null && notice.request === request.id ? notice : null);

	function decide(v: ApprovalView) {
		if (phase.kind !== 'confirming' || phase.request !== v.id || phase.revision !== v.revision)
			return;
		const { move, reason } = phase;
		const note = reason.trim();
		if (!canSubmitRejection(move.reason, note)) return;
		phase = { kind: 'submitting', request: v.id, revision: v.revision, move, reason };
		fork(
			actOutcome(
				fuselage.approvals.decide(v.id, {
					revision: v.revision,
					decision: move.decision,
					...(note === '' ? {} : { reason: note })
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						const failed =
							outcome.kind !== 'committed' &&
							outcome.kind !== 'pending_approval' &&
							outcome.kind !== 'running';
						notice = {
							request: v.id,
							text: outcomeText(fuselage, outcome),
							tone: failed ? 'error' : 'status'
						};
						if (outcome.kind === 'committed') {
							phase = { kind: 'idle' };
						}
						on_outcome?.(outcome, move.decision);
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						if (phase.kind === 'submitting' && phase.request === v.id) {
							phase = { kind: 'confirming', request: v.id, revision: v.revision, move, reason };
						}
					})
				)
			),
			(error) => {
				notice = { request: v.id, text: fuselage.t(error.message), tone: 'error' };
			}
		);
	}
</script>

{#if request.moves.length > 0 || currentNotice !== null}
	<div
		class={inline
			? inlineActive !== null || currentNotice !== null
				? 'flex w-full basis-full flex-col gap-2 border-t pt-2 text-sm'
				: 'inline-flex flex-wrap items-center gap-2'
			: 'flex flex-col gap-2'}
		data-view="approval-controls"
	>
		{#if request.moves.length > 0}
			{#if unanswerable}<p class="text-caption" role="status" data-view="approval-unanswerable">
					{msg(fuselage, 'approval.unanswerable')}
				</p>{/if}
			<!-- no partial decision: the request is decided whole -->
			{#if held > 1}<p class="text-caption" data-view="approval-applies-all">
					{msg(fuselage, 'approval.appliesAll', { n: held, rows: label(fuselage, request.model) })}
				</p>{/if}
			{#if inlineActive === null}
				<div class="flex flex-wrap gap-2">
					{#each decisions(request) as move (move.decision)}
						<Button
							variant={move.decision === 'approve' ? 'default' : 'outline'}
							class={move.decision === 'reject' ? 'text-destructive' : undefined}
							disabled={busy}
							data-decision={move.decision}
							onclick={() => {
								phase = {
									kind: 'confirming',
									request: request.id,
									revision: request.revision,
									move,
									reason: ''
								};
								notice = null;
							}}>{decisionText(move.decision)}</Button
						>
					{/each}
				</div>
			{:else}
				<form
					class="flex flex-col gap-2"
					data-decision={inlineActive.move.decision}
					onsubmit={(e) => {
						e.preventDefault();
						decide(request);
					}}
				>
					<label for={`${ids}-reason`} class="text-label"
						>{decisionText(inlineActive.move.decision)} · {inlineActive.move.reason === 'required'
							? msg(fuselage, 'approval.reasonRequired')
							: msg(fuselage, 'approval.reasonOptional')}</label
					>
					<Textarea
						id={`${ids}-reason`}
						rows={inline ? 2 : 3}
						required={inlineActive.move.reason === 'required'}
						disabled={busy}
						bind:value={
							() => inlineActive.reason,
							(next) => {
								if (phase.kind === 'confirming' && phase.request === request.id) {
									phase = { ...phase, reason: String(next ?? '') };
								}
							}
						}
					/>
					<div class="flex flex-wrap justify-between gap-2">
						<Button
							type="button"
							variant="ghost"
							disabled={busy}
							data-back
							onclick={() => {
								phase = { kind: 'idle' };
							}}>{msg(fuselage, 'approval.back')}</Button
						>
						<Button
							type="submit"
							variant="default"
							disabled={busy || !canSubmitRejection(inlineActive.move.reason, inlineActive.reason)}
							data-confirm>{decisionText(inlineActive.move.decision)}</Button
						>
					</div>
				</form>
			{/if}
		{/if}
		{#if currentNotice && rejecting === null}<p
				role={currentNotice.tone === 'error' ? 'alert' : 'status'}
				class={currentNotice.tone === 'error'
					? 'text-destructive text-xs'
					: 'text-muted-foreground text-xs'}
				data-view="approval-notice"
			>
				{currentNotice.text}
			</p>{/if}
	</div>
{/if}

<Dialog.Root
	open={rejecting !== null}
	on_open_change={(open) => {
		if (!open && !busy) phase = { kind: 'idle' };
	}}
>
	{#if rejecting !== null}
		<Dialog.Content class="max-w-md" data-view="approval-reject-dialog">
			<Dialog.Header>
				<Dialog.Title class="flex items-center gap-2">
					<Icon icon="lucide:triangle-alert" class="text-destructive size-4 shrink-0" />
					<span>{msg(fuselage, 'approval.rejectTitle')}</span>
				</Dialog.Title>
				<Dialog.Description>
					{#if rejectImpact.effect === 'remove_created'}
						{msg(fuselage, 'approval.rejectCreateImpact')}
					{:else if rejectImpact.effect === 'revert_updated'}
						{msg(fuselage, 'approval.rejectUpdateImpact')}
					{:else if rejectImpact.effect === 'cancel_delete'}
						{msg(fuselage, 'approval.rejectDeleteImpact')}
					{:else}
						{msg(fuselage, 'approval.rejectBulkImpact', { n: rejectImpact.rootCount })}
					{/if}
				</Dialog.Description>
			</Dialog.Header>

			<div class="flex flex-col gap-3">
				{#if rejectImpact.effect === 'revert_updated' && rejectImpact.changedRootFields.length > 0}
					<p class="text-muted-foreground text-xs" data-reject-fields>
						{msg(fuselage, 'approval.rejectUpdateFields', {
							fields: rejectImpact.changedRootFields
								.map((f) => label(fuselage, request.model, f))
								.join(', ')
						})}
					</p>
				{/if}

				{#if rejectImpact.effect === 'bulk'}
					<p class="text-muted-foreground text-xs" data-reject-bulk>
						{msg(fuselage, 'approval.rejectBulkBreakdown', {
							created: rejectImpact.rootCounts.create,
							updated: rejectImpact.rootCounts.update,
							deleted: rejectImpact.rootCounts.delete
						})}
					</p>
				{/if}

				{#if childTotal > 0}
					<p class="text-muted-foreground text-xs" data-reject-children>
						{msg(fuselage, 'approval.rejectChildrenImpact', {
							created: rejectImpact.childCounts.create,
							updated: rejectImpact.childCounts.update,
							deleted: rejectImpact.childCounts.delete
						})}
					</p>
				{/if}

				{#if rejectImpact.hasRebasedBaseline}
					<Alert variant="warning" size="sm" data-reject-rebased>
						<Icon icon="lucide:git-branch" class="size-4 shrink-0" />
						<p class="text-xs">{msg(fuselage, 'approval.rejectRebasedNote')}</p>
					</Alert>
				{/if}

				<form
					id={`${ids}-reject-form`}
					class="flex flex-col gap-2"
					data-decision="reject"
					onsubmit={(e) => {
						e.preventDefault();
						decide(request);
					}}
				>
					<label for={`${ids}-reject-reason`} class="text-label">
						{decisionText('reject')} · {rejecting.move.reason === 'required'
							? msg(fuselage, 'approval.reasonRequired')
							: msg(fuselage, 'approval.reasonOptional')}
					</label>
					<Textarea
						id={`${ids}-reject-reason`}
						rows={3}
						required={rejecting.move.reason === 'required'}
						disabled={busy}
						bind:value={
							() => rejecting.reason,
							(next) => {
								if (phase.kind === 'confirming' && phase.request === request.id) {
									phase = { ...phase, reason: String(next ?? '') };
								}
							}
						}
					/>
					{#if currentNotice}
						<p
							role={currentNotice.tone === 'error' ? 'alert' : 'status'}
							class={currentNotice.tone === 'error'
								? 'text-destructive text-xs'
								: 'text-muted-foreground text-xs'}
							data-view="approval-notice"
						>
							{currentNotice.text}
						</p>
					{/if}
				</form>
			</div>

			<Dialog.Footer>
				<Button
					type="button"
					variant="ghost"
					disabled={busy}
					data-back
					onclick={() => {
						phase = { kind: 'idle' };
					}}
				>
					{msg(fuselage, 'record.cancel')}
				</Button>
				<Button
					type="submit"
					form={`${ids}-reject-form`}
					variant="destructive"
					disabled={busy || !canSubmitRejection(rejecting.move.reason, rejecting.reason)}
					data-confirm
				>
					{#if busy}<Spinner class="size-3.5" />{/if}
					{msg(fuselage, 'approval.rejectConfirm')}
				</Button>
			</Dialog.Footer>
		</Dialog.Content>
	{/if}
</Dialog.Root>
