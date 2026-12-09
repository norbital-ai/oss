<!--
@component
A record's approval requests: a scope selector when there are several, the chosen request's timeline (one
node for the request, one per step; each node a button whose popover holds that step's back-and-forth), the rows it
holds when it holds more than one of its model (each as the model's list shows it, what the request did to it, and a
changed row's fields from what rejection restores to what they are now), its history
as the shared compact timeline (the last entry says where it stands and why), and, for whoever
may decide now, a two-step form: pick Approve, Reject, Request changes or (the requester) Withdraw, then give the
reason and confirm.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { ApprovalView, Outcome } from '../client/contract.js';
	/** Every request of one record (or one request), and what to do after a decision settles. */
	export type ApprovalPanelProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The record's requests; the open one is shown first, else the latest. */
		requests: readonly ApprovalView[];
		/** Each decision's outcome once it settles (the panel also shows it). */
		on_outcome?: (outcome: Outcome) => void;
	};
</script>

<script lang="ts">
	import ApprovalControls from './ApprovalControls.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import Glyph, { type GlyphName } from '../primitives/icon/Glyph.svelte';
	import { format } from '../kinds/kind.js';
	import { fuselage_of } from '../client/context.js';
	import { label, msg, catalogText } from '../text/messages.js';
	import { skipText } from '../record/history.js';
	import { approvalStatus, heldRows, moveText, opText } from './row.js';
	import Timeline from '../timeline/Timeline.svelte';
	import type { TimelineEntry } from '../timeline/timeline.js';
	import Table from '../table/Table.svelte';
	import Badge from '../primitives/badge/badge.svelte';
	import Value from '../cell/Value.svelte';
	import { label_read, type Ref } from '../relations/read-light.js';
	import { recordText } from '../kinds/record-text.js';

	let { ctx, requests, on_outcome }: ApprovalPanelProps = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const ids = $props.id();
	type Entry = ApprovalView['log'][number];
	type Look = 'done' | 'active' | 'changes' | 'rejected' | 'withdrawn' | 'later';
	type Node = {
		key: string;
		label: string;
		caption: string;
		look: Look;
		entries: readonly Entry[];
	};

	const locale = $derived(kinds.locale ?? fuselage.locale);
	const at = (value: string) => format({ kind: 'instant' }, value, { locale, zone: kinds.zone });
	const day = (value: string) =>
		new Intl.DateTimeFormat(locale, {
			day: 'numeric',
			month: 'short',
			...(kinds.zone === undefined ? {} : { timeZone: kinds.zone })
		}).format(new Date(value));
	const who = (p: { ref: string; name: string | null }) =>
		p.name ??
		(p.ref.startsWith('system:')
			? catalogText(fuselage, 'record.actor.system', 'Automation')
			: p.ref.replace(/^[a-z]+:/i, ''));
	const OPEN = new Set(['Pending', 'ChangesRequested']);
	const DECISIVE = new Set<Entry['move']>([
		'approve',
		'reject',
		'request_changes',
		'supersede',
		'withdraw'
	]);

	// oldest first: a request's number is its place in the record's history
	const ordered = $derived([...requests].sort((a, b) => a.at.localeCompare(b.at)));
	let picked = $state<string | null>(null);
	const current = $derived(
		requests.find((r) => r.id === picked) ??
			requests.find((r) => OPEN.has(r.status)) ??
			ordered[ordered.length - 1] ??
			null
	);

	const LOOK_TEXT: Readonly<Record<Look, string>> = {
		done: 'Done',
		active: 'Waiting',
		changes: 'Changes requested',
		rejected: 'Rejected',
		withdrawn: 'Withdrawn',
		later: 'Later'
	};
	const lookText = (look: Look) => catalogText(fuselage, `approval.look.${look}`, LOOK_TEXT[look]);

	function nodes(v: ApprovalView): Node[] {
		const request = v.log.find((e) => e.move === 'request');
		const closed = v.status === 'Approved' || v.status === 'Superseded';
		return [
			{
				key: 'request',
				label: msg(fuselage, 'approval.move.request'),
				caption: `${who(request?.by ?? v.requester)} · ${day(request?.at ?? v.at)}`,
				look: 'done',
				entries: request === undefined ? [] : [request]
			},
			...v.steps.map((s, i): Node => {
				const entries = v.log.filter((e) => e.move !== 'request' && e.step === i);
				const look: Look =
					closed || i < v.step
						? 'done'
						: i > v.step
							? 'later'
							: v.status === 'Pending'
								? 'active'
								: v.status === 'ChangesRequested'
									? 'changes'
									: v.status === 'Withdrawn'
										? 'withdrawn'
										: 'rejected';
				const last = [...entries].reverse().find((e) => DECISIVE.has(e.move));
				return {
					key: `step-${i}`,
					label: s.name,
					caption:
						look === 'active' || look === 'later'
							? lookText(look)
							: last === undefined
								? ''
								: look === 'withdrawn'
									? `${msg(fuselage, 'approval.withdrawnBy', { who: who(last.by) })} · ${day(last.at)}`
									: `${who(last.by)} · ${day(last.at)}`,
					look,
					entries
				};
			})
		];
	}
	const NODE: Readonly<Record<Look, string>> = {
		done: 'border-success bg-success text-success-foreground',
		active: 'border-brand bg-background text-brand',
		changes: 'border-warning bg-warning text-warning-foreground',
		rejected: 'border-destructive bg-destructive text-destructive-foreground',
		withdrawn: 'border-border bg-muted text-muted-foreground',
		later: 'border-border bg-muted text-muted-foreground'
	};
	const glyph = (look: Look): GlyphName | null =>
		look === 'done' ? 'check' : look === 'changes' ? 'alert' : look === 'rejected' ? 'x' : null;
	const changedText = (v: ApprovalView, e: Entry) =>
		(e.changed ?? []).map((f) => label(fuselage, v.model, f)).join(', ');
	/** One move as a timeline entry: what · who · when, its reason quoted, what it changed or rolled back below. */
	const entryOf = (v: ApprovalView, e: Entry, k: number): TimelineEntry => ({
		key: `${k}`,
		action: e.move,
		line: [moveText(fuselage, e.move), who(e.by), at(e.at)],
		quote: e.reason,
		notes: [
			...(e.move === 'resubmit' && changedText(v, e) !== ''
				? [{ kind: 'changed', text: msg(fuselage, 'approval.changed', { fields: changedText(v, e) }) }]
				: []),
			...(e.rolled_back !== undefined && e.rolled_back.length > 0
				? [{
						kind: 'rolled-back',
						text: `${msg(fuselage, 'approval.rolled_back')}: ${e.rolled_back
							.map((r) => `${label(fuselage, r.model)} ${catalogText(fuselage, `approval.action.${r.action}`, r.action)}`)
							.join(', ')}`
					}]
				: []),
			...(e.skipped !== undefined && e.skipped.length > 0
				? [{
						kind: 'skipped',
						warn: true,
						text: `${msg(fuselage, 'approval.skipped')}: ${e.skipped
							.map((x) => `${label(fuselage, x.model, x.field)} (${skipText(fuselage, x.reason)})`)
							.join(', ')}`
					}]
				: [])
		]
	});

	// the rows a request holds, when it holds more than one of its model: one table per model, its own first
	type Held = ApprovalView['records'][number];
	const catalog = $derived(kinds.catalog);
	const held = $derived(current !== null && heldRows(current).length > 1 ? current.records : []);
	const heldModels = $derived(
		current === null || held.length === 0 ? [] : [...new Set([current.model, ...held.map((r) => r.model)])]
	);
	const heldById = $derived(new Map(held.map((r) => [r.id, r])));
	const OP_TONE: Readonly<Record<Held['op'], string>> = {
		create: 'border-brand/20 bg-brand-muted text-brand-text',
		update: 'border-tone-warning-border bg-tone-warning-bg text-tone-warning-text',
		delete: 'border-destructive/30 text-destructive'
	};
	/** A changed field's relation target, when it has one. */
	const targetOf = (model: string, field: string) => {
		const targets = catalog?.[model]?.relations?.[field]?.targets ?? [];
		return targets.length === 1 ? targets[0] : undefined;
	};
	// the changed relations' targets, before and after, labelled in one read
	const changedRefs = $derived.by(() => {
		const ids = new Map<string, Set<string>>();
		for (const r of held)
			for (const c of r.changes ?? []) {
				const target = targetOf(r.model, c.field);
				if (target === undefined) continue;
				const set = ids.get(target) ?? new Set<string>();
				for (const value of [c.before, c.after]) if (typeof value === 'string') set.add(value);
				ids.set(target, set);
			}
		return [...ids].filter(([, set]) => set.size > 0);
	});
	const refLabels = $derived(
		changedRefs.length === 0
			? null
			: fuselage.query(
					Object.fromEntries(
						changedRefs.flatMap(([target, ids]) =>
							Object.entries(label_read(catalog, target, { where: { id: { in: [...ids] } }, limit: ids.size }))
						)
					)
				)
	);
	const refOf = (model: string, field: string, value: unknown): Ref | undefined => {
		const target = targetOf(model, field);
		if (target === undefined || typeof value !== 'string') return undefined;
		const hit = refLabels?.current?.[target]?.rows.find((row) => row.id === value);
		return hit === undefined ? undefined : { of: target, text: recordText(catalog?.[target], hit) || value };
	};
	const heldColumns = (model: string) => [
		{ field: 'id', label: msg(fuselage, 'approval.change'), cell: heldChange },
		...Object.keys(catalog?.[model]?.fields ?? {}).filter((field) => field !== 'id')
	];

	// the node whose popover is open: hover, keyboard focus or a tap opens it, Escape or leaving it closes it
	let shown = $state<string | null>(null);
	let pointing = false;
</script>

<!-- what the request does to one row; a changed row's fields from what rejection restores to what they are now -->
{#snippet heldChange({ value }: { value: unknown })}
	{@const r = typeof value === 'string' ? heldById.get(value) : undefined}
	{#if r !== undefined}<div class="flex min-w-0 flex-col items-start gap-1" data-held-op={r.op}>
			<Badge variant="outline" class={OP_TONE[r.op]}>{opText(fuselage, r.op)}</Badge>
			{#each r.changes ?? [] as c (c.field)}{@const kind = catalog?.[r.model]?.fields[c.field]}<span
					class="flex min-w-0 flex-wrap items-center gap-1 text-xs"
					data-changed={c.field}
				>
					<span class="text-muted-foreground">{label(fuselage, r.model, c.field)}</span>
					<span class="text-muted-foreground line-through" data-before
						><Value {ctx} value={c.before} {kind} ref={refOf(r.model, c.field, c.before)} name={c.field} dense link={false} /></span
					>
					<Glyph name="right" class="size-3 shrink-0" />
					<span data-after
						><Value {ctx} value={c.after} {kind} ref={refOf(r.model, c.field, c.after)} name={c.field} dense link={false} /></span
					>
				</span>{/each}
		</div>{/if}
{/snippet}

{#if current !== null}
	{@const v = current}
	{@const steps = nodes(v)}
	<div class="@container flex flex-col gap-4 text-sm" data-view="approval" data-status={v.status}>
		{#if requests.length > 1}
			<div class="flex flex-wrap items-center gap-2">
				<label for={`${ids}-scope`} class="text-label"
					>{msg(fuselage, 'approval.request')}</label
				>
				<select
					id={`${ids}-scope`}
					class="border-input bg-background focus-visible:ring-ring/40 h-8 min-w-0 rounded-md border px-2 text-sm focus-visible:ring-2 focus-visible:outline-none"
					value={v.id}
					onchange={(e) => {
						picked = e.currentTarget.value;
					}}
					data-view="approval-scope"
				>
					{#each [...ordered.entries()].reverse() as [i, r] (r.id)}<option value={r.id}
							>#{i + 1} · {approvalStatus(fuselage, r.status)} · {day(r.at)}</option
						>{/each}
				</select>
			</div>
		{/if}

		<ol class="flex overflow-x-auto pb-1" data-view="approval-timeline">
			{#each steps as node, i (node.key)}
				{@const last = i === steps.length - 1}
				<li
					class="relative flex min-w-24 flex-1 flex-col items-center gap-1 px-1 text-center"
					data-step={node.key}
					data-look={node.look}
				>
					{#if !last}<span
							class={[
								'absolute top-3.5 left-1/2 h-0.5 w-full',
								node.look === 'done' && steps[i + 1]?.look !== 'later' ? 'bg-success' : 'bg-border'
							]}
							aria-hidden="true"
						></span>{/if}
					<Popover.Root
						open={shown === node.key}
						on_open_change={(open) => {
							shown = open ? node.key : shown === node.key ? null : shown;
						}}
					>
						<Popover.Trigger
							open_on_hover
							open_delay={100}
							close_delay={150}
							aria-label={`${node.label}: ${lookText(node.look)}`}
							data-node={node.look}
							class="focus-visible:ring-ring/40 relative z-10 grid size-7 shrink-0 place-items-center rounded-full border-2 focus-visible:ring-2 focus-visible:outline-none @max-sm:size-11 {NODE[
								node.look
							]}"
							onpointerdown={() => {
								pointing = true;
							}}
							onclick={() => {
								pointing = false;
							}}
							onfocus={() => {
								if (!pointing) shown = node.key;
								pointing = false;
							}}
							onblur={() => {
								if (shown === node.key) shown = null;
							}}
						>
							{#if node.look === 'active'}<span
									class="bg-brand/30 absolute inset-0 animate-ping rounded-full motion-reduce:animate-none"
									aria-hidden="true"
								></span><span class="bg-brand size-2.5 rounded-full" aria-hidden="true"
								></span>{:else}{@const g = glyph(node.look)}{#if g !== null}<Glyph
										name={g}
										class="size-3.5"
									/>{/if}{/if}
						</Popover.Trigger>
						<Popover.Content
							on_open_auto_focus={(e) => e.preventDefault()}
							class="flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 p-3"
							data-view="approval-step-log"
						>
							<p class="text-sm font-semibold">{node.label}</p>
							{#if node.entries.length === 0}<p class="text-meta">
									{node.look === 'active'
										? msg(fuselage, 'approval.noDecision')
										: lookText(node.look)}
								</p>
							{:else}<Timeline entries={node.entries.map((e, k) => entryOf(v, e, k))} />{/if}
						</Popover.Content>
					</Popover.Root>
					<span class="max-w-full truncate text-sm font-medium" data-label>{node.label}</span>
					{#if node.caption}<span class="text-meta max-w-full truncate" data-caption
							>{node.caption}</span
						>{/if}
				</li>
			{/each}
		</ol>

		{#if held.length > 0}
			<!-- every row the request holds, each opening its own record: one decision takes them all -->
			<section class="flex min-w-0 flex-col gap-3" data-view="approval-rows">
				{#each heldModels as model (model)}
					{@const ids = held.filter((r) => r.model === model).map((r) => r.id)}
					<Table
						{ctx}
						of={model}
						key={`approval-${v.id}-${model}`}
						hidden_where={{ id: { in: ids } }}
						columns={heldColumns(model)}
						toolbar={{ title: `${ids.length} ${label(fuselage, model)}`, new: false, delete: false, select: false, actions: false }}
					/>
				{/each}
			</section>
		{/if}

		{#if v.log.length > 1}
			<!-- every round in order (requested, changes asked and why, resubmitted, …), not only the current step's -->
			<section class="flex flex-col gap-2" data-view="approval-history">
				<p class="text-label">{msg(fuselage, 'approval.history')}</p>
				<Timeline entries={v.log.map((e, k) => entryOf(v, e, k))} label={msg(fuselage, 'approval.history')} />
			</section>
		{/if}

		{#if v.status !== 'Pending' && v.log.length <= 1}
			<!-- where a request with no history stands; once it has one, its last entry says so and why -->
			{@const last = [...v.log].reverse().find((e) => DECISIVE.has(e.move))}
			<div class="flex flex-col gap-0.5" role="status" data-view="approval-outcome">
				<p class="font-medium">{approvalStatus(fuselage, v.status)}{last === undefined ? '' : ` · ${who(last.by)}`}</p>
				{#if last?.reason}<p class="text-caption whitespace-pre-wrap wrap-anywhere" data-reason>
						“{last.reason}”
					</p>{/if}
			</div>
		{/if}

		{#if v.stalled}<p class="text-caption text-destructive" role="status" data-view="approval-stalled">
				{msg(fuselage, 'approval.stalled')}
			</p>{/if}

		{#if v.status === 'ChangesRequested' && v.mine}<p
				class="text-caption"
				role="status"
				data-view="approval-resubmit"
			>
				{msg(fuselage, 'approval.resubmitOnSave')}
			</p>{/if}

		<ApprovalControls {ctx} request={v} {on_outcome} />
	</div>
{/if}
