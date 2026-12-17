<!--
@component
The approval decision buttons (`Approve`, `Reject`, `Request changes`, `Withdraw`) and two-step reason form for one
approval request; a request holding many rows says a decision takes them all. Shared by `ApprovalPanel` and
`RecordShell`'s footer.
-->
<script lang="ts">
	import { Effect } from 'effect';
	import type { ApprovalDecision, ApprovalView, Outcome, UiContext } from '../client/contract.js';
	import { actOutcome, outcomeText } from '../actions/outcome.js';
	import { fuselage_of } from '../client/context.js';
	import { Button } from '../primitives/button/index.js';
	import Textarea from '../primitives/textarea/textarea.svelte';
	import { fork } from '../effect/index.js';
	import { catalogText, label, msg } from '../text/messages.js';
	import { heldRows } from './row.js';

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
		| { readonly kind: 'confirming'; readonly request: string; readonly revision: number; readonly move: Move; readonly reason: string }
		| { readonly kind: 'submitting'; readonly request: string; readonly revision: number; readonly move: Move; readonly reason: string };

	let phase = $state<Phase>({ kind: 'idle' });
	let notice = $state<{ readonly request: string; readonly text: string; readonly tone: 'status' | 'error' } | null>(null);

	const active = $derived(phase.kind !== 'idle' && phase.request === request.id && phase.revision === request.revision ? phase : null);
	const busy = $derived(phase.kind === 'submitting');
	const currentNotice = $derived(notice !== null && notice.request === request.id ? notice : null);

	function decide(v: ApprovalView) {
		if (phase.kind !== 'confirming' || phase.request !== v.id || phase.revision !== v.revision) return;
		const { move, reason } = phase;
		const note = reason.trim();
		if (move.reason === 'required' && note === '') return;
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
			? active !== null || currentNotice !== null
				? 'flex w-full flex-col gap-2 border-t pt-2 text-sm'
				: 'inline-flex flex-wrap items-center gap-2'
			: 'flex flex-col gap-2'}
		data-view="approval-controls"
	>
		{#if request.moves.length > 0}
			<!-- no partial decision: the request is decided whole -->
			{#if held > 1}<p class="text-caption" data-view="approval-applies-all">
					{msg(fuselage, 'approval.appliesAll', { n: held, rows: label(fuselage, request.model) })}
				</p>{/if}
			{#if active === null}
				<div class="flex flex-wrap gap-2">
					{#each decisions(request) as move (move.decision)}
						<Button
							variant={move.decision === 'approve' ? 'default' : 'outline'}
							class={move.decision === 'reject' ? 'text-destructive' : undefined}
							disabled={busy}
							data-decision={move.decision}
							onclick={() => {
								phase = { kind: 'confirming', request: request.id, revision: request.revision, move, reason: '' };
								notice = null;
							}}>{decisionText(move.decision)}</Button
						>
					{/each}
				</div>
			{:else}
				<form
					class="flex flex-col gap-2"
					data-decision={active.move.decision}
					onsubmit={(e) => {
						e.preventDefault();
						decide(request);
					}}
				>
					<label for={`${ids}-reason`} class="text-label"
						>{decisionText(active.move.decision)} · {active.move.reason === 'required'
							? msg(fuselage, 'approval.reasonRequired')
							: msg(fuselage, 'approval.reasonOptional')}</label
					>
					<Textarea
						id={`${ids}-reason`}
						rows={inline ? 2 : 3}
						required={active.move.reason === 'required'}
						disabled={busy}
						bind:value={
							() => active.reason,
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
							variant={active.move.decision === 'reject' ? 'destructive' : 'default'}
							disabled={busy || (active.move.reason === 'required' && active.reason.trim() === '')}
							data-confirm>{decisionText(active.move.decision)}</Button
						>
					</div>
				</form>
			{/if}
		{/if}
		{#if currentNotice}<p
				role={currentNotice.tone === 'error' ? 'alert' : 'status'}
				class={currentNotice.tone === 'error' ? 'text-destructive text-xs' : 'text-muted-foreground text-xs'}
				data-view="approval-notice"
			>
				{currentNotice.text}
			</p>{/if}
	</div>
{/if}
