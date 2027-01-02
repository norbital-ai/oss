<!--
@component
The record header's history trigger opens a vertical timeline of revisions, an open request's steps above them. Each
unfolds in place to what it changed, field by field. From there a past revision opens in the record's own
representation, or as its captured data where its schema or values no longer fit.
-->
<script lang="ts" module>
	/** The history popover: closed, open, or open on what the record's open request changed. */
	export type HistoryView = 'closed' | 'open' | 'request';
</script>

<script lang="ts">
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { watch } from '../behaviors/index.js';
	import { changed_refs, type HeldChanges } from '../approval/changed.svelte.js';
	import ChangedFields from '../approval/ChangedFields.svelte';
	import RequestChanges from '../approval/RequestChanges.svelte';
	import Button from '../primitives/button/button.svelte';
	import type { Values } from '../model/types.js';
	import type { ApprovalView, UiContext } from '../client/contract.js';
	import { historyStatus, moveText } from '../approval/row.js';
	import { recordText } from '../kinds/record-text.js';
	import { Effect } from 'effect';
	import { observe_once } from '../effect/index.js';
	import { format } from '../kinds/kind.js';
	import type { RecordHistoryConfig } from './history.js';
	import { fuselage_of } from '../client/context.js';
	import * as Popover from '../primitives/popover/index.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import Timeline from '../timeline/Timeline.svelte';
	import { revisionAction, type TimelineEntry } from '../timeline/timeline.js';
	import { checkpoints, type Checkpoint, type FieldChange } from './history.js';
	import { by_id, first_of, page_of, READ_LIMIT, request_json } from '../read/request.js';
	import { label, msg, catalogText } from '../text/messages.js';
	import { label_read } from '../relations/select.js';

	let {
		ctx,
		of,
		latest,
		viewing,
		history,
		config = {},
		approvals = [],
		pending_approval = false,
		can_scrub = true,
		held,
		row,
		shown = $bindable('closed'),
		onload,
		onpick
	}: {
		ctx: UiContext;
		/** The record's approval requests: their decisions join the timeline (a request for changes writes no revision). */
		approvals?: readonly ApprovalView[];
		/** Whether an open approval request is awaiting action on this record. */
		pending_approval?: boolean;
		/** Whether the viewer may scrub to other history revisions; `false` in fixated approval mode. */
		can_scrub?: boolean;
		/** What the open request changed on this record. */
		held: HeldChanges;
		/** The live record. */
		row: Values;
		/** Whether the history is open, and on what; bindable. */
		shown?: HistoryView;
		of: string;
		config?: RecordHistoryConfig;
		/** The live record's revision. */
		latest: number;
		/** The revision shown in the body; `null` is the live record. */
		viewing: number | null;
		/** The revisions' details, read on first opening (`onload`); `null` until then. */
		history: Effect.Effect<readonly Checkpoint[], Error> | null;
		onload: () => void;
		/** A revision to show, the instant it was written, and its field changes; `null` (or `latest`)
		 * returns to the live record. */
		onpick: (revision: number | null, at: string | null, changes?: readonly FieldChange[]) => void;
	} = $props();
	const fuselage = $derived(fuselage_of(ctx));
	const kinds = $derived(ctx.ui.kinds);
	const clock = untrack(() => fuselage.clock('minute'));
	const relative = $derived(new Intl.RelativeTimeFormat(fuselage.locale, { numeric: 'auto' }));
	const stamp = (at: Checkpoint['at']) =>
		format({ kind: 'instant' }, at, { locale: fuselage.locale, zone: kinds.zone });
	/** How long before the page's current instant a revision was written, in its largest whole unit. */
	function ago(at: string): string {
		const seconds = Math.round((Date.parse(at) - Date.parse(clock.now)) / 1000);
		if (!Number.isFinite(seconds)) return '';
		if (Math.abs(seconds) < 60) return relative.format(0, 'second');
		const minutes = Math.round(seconds / 60);
		if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute');
		const hours = Math.round(minutes / 60);
		if (Math.abs(hours) < 24) return relative.format(hours, 'hour');
		const days = Math.round(hours / 24);
		if (Math.abs(days) < 30) return relative.format(days, 'day');
		const months = Math.round(days / 30);
		return Math.abs(months) < 12
			? relative.format(months, 'month')
			: relative.format(Math.round(months / 12), 'year');
	}
	let refresh = $state(0);
	const open = $derived(shown !== 'closed');
	/** The entries a person folded or unfolded against how each opens. */
	const turned = new SvelteSet<string>();
	watch(
		() => open,
		(now) => {
			turned.clear();
			if (!now) return;
			refresh++;
			onload();
		}
	);
	const turn = (key: string) => {
		if (!turned.delete(key)) turned.add(key);
	};

	const actorKey = (actor: NonNullable<Checkpoint['actor']>) => `${actor.kind}:${actor.id}`;
	// who wrote a revision: a member by name when this caller may read them, else what kind of actor it was
	const names = new Map<string, string>();
	const approvalNames = $derived.by(() => {
		const out = new Map<string, string>();
		for (const request of approvals) {
			if (request.requester.name) out.set(request.requester.ref, request.requester.name);
			for (const entry of request.log) {
				if (entry.by.name) out.set(entry.by.ref, entry.by.name);
			}
		}
		return out;
	});
	function who(actor: Checkpoint['actor']): Effect.Effect<string> {
		if (actor === null) return Effect.succeed(msg(fuselage, 'record.actor.unknown'));
		if (actor.kind !== 'member')
			return Effect.succeed(
				catalogText(
					fuselage,
					`record.actor.${actor.kind}`,
					actor.kind === 'system'
						? 'Automation'
						: actor.kind === 'api_key'
							? 'API key'
							: actor.kind === 'envoy'
								? 'Envoy'
								: 'Visitor'
				)
			);
		const known = names.get(actor.id) ?? approvalNames.get(actorKey(actor));
		return known !== undefined
			? Effect.succeed(known)
			: fuselage.query(by_id('sys_user', actor.id)).pipe(
					Effect.map((answer) => {
						const user = first_of(answer, 'sys_user');
						return String(user?.['name'] ?? user?.['email'] ?? actor.id);
					}),
					Effect.tap((name) =>
						Effect.sync(() => {
							names.set(actor.id, name);
						})
					),
					Effect.catch((error) =>
						error._tag === 'ReadFailed' && error.code === 'forbidden'
							? Effect.sync(() => {
									names.set(actor.id, actor.id);
									return actor.id;
								})
							: Effect.logWarning(`Failed to load actor name for ${actor.id}`, error).pipe(
									Effect.as(actor.id)
								)
					)
				);
	}

	/** A revision's changed fields, at most three named. */
	function changed(c: Checkpoint, model: string): string {
		if (c.changes.length === 0) return msg(fuselage, 'record.noVisibleChanges');
		const named = c.changes
			.slice(0, 3)
			.map(({ field }) => label(fuselage, model, field))
			.join(', ');
		return c.changes.length > 3
			? msg(fuselage, 'record.changedMore', { fields: named, more: c.changes.length - 3 })
			: named;
	}
	const ACTION_TEXT = {
		create: 'record.created',
		update: 'record.updated',
		move: 'record.moved',
		delete: 'record.erased',
		rollback: 'record.rolledBack'
	} as const;
	const states = (model: string) =>
		new Set(
			Object.entries(kinds.catalog?.[model]?.fields ?? {})
				.filter(([, kind]) => kind.kind === 'state')
				.map(([field]) => field)
		);
	type Event = { key: string; of: string; subject: string; checkpoint: Checkpoint; own: boolean };
	/** An entry and what it unfolds to: a revision's changes, or the open request's. */
	type Entry = TimelineEntry & { readonly unfolds?: Event | 'request' };
	type LoadedHistory = {
		list: readonly Event[];
		partial: boolean;
		names: ReadonlyMap<string, string>;
	};
	function visible(c: Checkpoint, model: string, fields?: readonly string[]): Checkpoint {
		return {
			...c,
			changes: c.changes.filter(
				({ field }) =>
					!kinds.catalog?.[model]?.fields[field]?.hidden &&
					(fields === undefined || fields.includes(field))
			)
		};
	}
	const rootHistory = observe_once<readonly Checkpoint[], Error>(() => (open ? history : null));
	const loaded = observe_once<LoadedHistory, Error>(() => {
		if (!open || history === null) return null;
		void refresh;
		if (rootHistory.loading || rootHistory.error !== undefined) return null;
		const root = rootHistory.current;
		if (root === undefined) return null;
		return Effect.gen(function* () {
			const related = yield* Effect.forEach(
				config.sources ?? [],
				(source) =>
					Effect.result(
						Effect.gen(function* () {
							const records =
								page_of(
									yield* fuselage.query(
										kinds.catalog?.[source.of]?.record_label !== undefined
											? label_read(kinds.catalog, source.of, {
													where: source.where,
													limit: READ_LIMIT
												})
											: request_json({ [source.of]: { where: source.where, limit: READ_LIMIT } })
									),
									source.of
								)?.rows ?? [];
							const groups = yield* Effect.forEach(
								records,
								(row) =>
									fuselage.history(source.of, row.id).pipe(
										Effect.map((answer) => {
											const subject =
												recordText(kinds.catalog?.[source.of], row) || label(fuselage, source.of);
											return checkpoints(answer).map((checkpoint) => ({
												key: `${source.of}:${row.id}:${checkpoint.revision}`,
												of: source.of,
												subject,
												checkpoint: visible(checkpoint, source.of, source.fields),
												own: false
											}));
										})
									),
								{ concurrency: 'unbounded' }
							);
							return groups.flat();
						})
					),
				{ concurrency: 'unbounded' }
			);
			const list: Event[] = root.map((checkpoint) => ({
				key: `${of}:${checkpoint.revision}`,
				of,
				subject: label(fuselage, of),
				checkpoint: visible(checkpoint, of, config.fields),
				own: true
			}));
			for (const result of related)
				if (result._tag === 'Success')
					list.push(
						...result.success.filter(
							(event) =>
								event.checkpoint.changes.length > 0 ||
								event.checkpoint.restored_from !== null ||
								event.checkpoint.approval !== null
						)
					);
			// every writer named once, before the timeline shows
			const actors = new Map(
				list.flatMap((e) =>
					e.checkpoint.actor === null
						? []
						: [[actorKey(e.checkpoint.actor), e.checkpoint.actor] as const]
				)
			);
			const names = new Map(
				yield* Effect.forEach(
					[...actors],
					([key, actor]) => Effect.map(who(actor), (name) => [key, name] as const),
					{
						concurrency: 'unbounded'
					}
				)
			);
			return {
				names,
				list: list.sort(
					(a, b) =>
						// the live record's current revision anchors the timeline, whatever related records did later
						(b.own && b.checkpoint.revision >= latest ? 1 : 0) -
							(a.own && a.checkpoint.revision >= latest ? 1 : 0) ||
						(b.checkpoint.at ?? '').localeCompare(a.checkpoint.at ?? '') ||
						(b.own ? 1 : 0) - (a.own ? 1 : 0) ||
						b.checkpoint.revision - a.checkpoint.revision ||
						a.key.localeCompare(b.key)
				),
				partial: related.some((result) => result._tag === 'Failure')
			};
		});
	});
	// a decision on the record's requests is an entry of its own, among the revisions by when it was made
	type Decision = TimelineEntry & { at: string };
	const DECIDED = new Set<ApprovalView['log'][number]['move']>([
		'approve',
		'reject',
		'request_changes',
		'supersede',
		'withdraw'
	]);
	const decisions = $derived(
		approvals
			.flatMap((request) =>
				request.log.flatMap((e, i): Decision[] => {
					if (!DECIDED.has(e.move)) return [];
					const stepName = request.steps[e.step]?.name;
					return [
						{
							key: `${request.id}:${i}`,
							at: e.at,
							action: e.move,
							line: [
								moveText(fuselage, e.move),
								e.by.name ?? e.by.ref.replace(/^[a-z]+:/i, ''),
								stamp(e.at),
								...(stepName === undefined ? [] : [fuselage.t(stepName)])
							],
							quote: e.reason,
							data: { 'data-history-decision': `${request.id}:${i}` }
						}
					];
				})
			)
			.sort((a, b) => b.at.localeCompare(a.at))
	);
	/** Open approval steps from furthest future down to the active step, woven above the current revision. */
	const futureSteps = $derived.by((): readonly Entry[] => {
		const openRequest = approvals.find(
			(r) => r.status === 'Pending' || r.status === 'ChangesRequested'
		);
		if (openRequest === undefined) return [];
		const out: Entry[] = [];
		for (let i = openRequest.steps.length - 1; i >= openRequest.step; i--) {
			const step = openRequest.steps[i];
			if (step === undefined) continue;
			const current = i === openRequest.step;
			const status = current
				? openRequest.status === 'ChangesRequested'
					? 'changes'
					: 'active'
				: 'future';
			const look =
				status === 'changes'
					? catalogText(fuselage, 'approval.look.changes', 'Changes requested')
					: status === 'active'
						? catalogText(fuselage, 'approval.look.active', 'Waiting')
						: catalogText(fuselage, 'approval.look.later', 'Later');
			const gates = 'all' in step ? step.all : [step];
			const assignees = [
				...new Set([
					...gates.flatMap((gate) => gate.teams.map((id) => openRequest.team_names[id] ?? id)),
					...gates.flatMap((gate) => gate.users.map((id) => openRequest.user_names[id] ?? id))
				])
			];
			const key = `step:${openRequest.id}:${i}`;
			out.push({
				key,
				...(current && held.rows.length > 0
					? {
							unfolds: 'request' as const,
							interaction: {
								kind: 'expand' as const,
								expanded: (shown === 'request') !== turned.has(key),
								ontoggle: () => turn(key)
							}
						}
					: {}),
				action: status === 'changes' ? 'request_changes' : 'step',
				status,
				line: [fuselage.t(step.name), look],
				...(assignees.length > 0
					? { notes: [{ kind: 'assignees', text: assignees.join(', ') }] }
					: {}),
				data: {
					'data-history-step': i,
					'data-look': status === 'changes' ? 'changes' : status === 'active' ? 'active' : 'later'
				}
			});
		}
		return out;
	});
	/** One revision as a timeline entry: what it did · who · when, its fields and request state quietly below. */
	function revisionEntry(event: Event, names: ReadonlyMap<string, string>): Entry {
		const c = event.checkpoint;
		const current = isCurrent(event);
		const action = revisionAction(c, states(event.of));
		const what =
			action === 'restore'
				? msg(fuselage, 'record.restored_from', { n: c.restored_from ?? 0 })
				: msg(fuselage, ACTION_TEXT[action]);
		const by =
			c.actor === null
				? msg(fuselage, 'record.actor.unknown')
				: (names.get(actorKey(c.actor)) ?? c.actor.id);
		return {
			key: event.key,
			action,
			line: [
				event.own ? what : `${event.subject} · ${what}`,
				by,
				c.at === null ? stamp(c.at) : `${stamp(c.at)} (${ago(c.at)})`,
				`#${c.revision}`
			],
			notes: [
				...(action === 'update' || action === 'move'
					? [{ kind: 'fields', text: changed(c, event.of) }]
					: []),
				...(c.approval?.status == null
					? []
					: [
							{
								kind: 'approval',
								text: historyStatus(fuselage, c.approval.status)
							}
						])
			],
			...(current
				? { mark: { text: msg(fuselage, 'record.current') } }
				: c.valid
					? {}
					: { mark: { text: msg(fuselage, 'record.historyInvalid'), warn: true } }),
			current,
			...(c.changes.length > 0 || (event.own && !current)
				? {
						unfolds: event,
						interaction: {
							kind: 'expand' as const,
							expanded: turned.has(event.key),
							ontoggle: () => turn(event.key)
						}
					}
				: {}),
			data: {
				'data-history-model': event.of,
				'data-history-revision': c.revision,
				'data-history-valid': c.valid
			}
		};
	}
	/** The entries newest first (the current revision leads), each decision before the revisions written ahead of it. */
	const merged = (result: LoadedHistory): readonly Entry[] => {
		const out: Entry[] = [];
		let next = 0;
		for (const event of result.list) {
			const at = isCurrent(event) ? null : event.checkpoint.at;
			for (; at !== null && next < decisions.length && (decisions[next]?.at ?? '') > at; next++) {
				const d = decisions[next];
				if (d !== undefined) out.push(d);
			}
			out.push(revisionEntry(event, result.names));
		}
		return [...futureSteps, ...out, ...decisions.slice(next)];
	};
	const isCurrent = (event: Event) =>
		latest > 0 && event.own && event.checkpoint.revision >= latest;
	const refOf = changed_refs(
		() => ctx,
		() =>
			(loaded.current?.list ?? []).flatMap((event) =>
				turned.has(event.key) ? [{ model: event.of, changes: event.checkpoint.changes }] : []
			)
	);
</script>

{#snippet unfolded({ unfolds }: Entry)}
	{#if unfolds === 'request'}<RequestChanges {ctx} {held} model={of} {row} />
	{:else if unfolds !== undefined}
		{@const { checkpoint } = unfolds}
		<div class="flex min-w-0 flex-col items-start gap-2">
			{#if checkpoint.changes.length > 0}<ChangedFields
					{ctx}
					model={unfolds.of}
					changes={checkpoint.changes}
					{refOf}
					row={checkpoint.values}
				/>{/if}
			{#if can_scrub && unfolds.own && !isCurrent(unfolds) && checkpoint.revision !== viewing}<Button
					variant="outline"
					onclick={() => onpick(checkpoint.revision, checkpoint.at, checkpoint.changes)}
					data-show-version>{msg(fuselage, 'record.showVersion')}</Button
				>{/if}
		</div>
	{/if}
{/snippet}

<Popover.Root bind:open={() => open, (next) => (shown = next ? 'open' : 'closed')}>
	<Popover.Trigger
		class="text-muted-foreground hover:bg-muted hover:text-foreground active:scale-[0.98] active:bg-muted focus-visible:ring-ring/40 relative grid size-9 shrink-0 place-items-center rounded-md transition-[color,background-color,scale] outline-none focus-visible:ring-2 md:size-8"
		aria-label={msg(fuselage, 'record.history')}
		title={latest > 0
			? msg(fuselage, 'record.revisionOf', {
					n: viewing ?? latest,
					total: latest
				})
			: msg(fuselage, 'record.history')}
		data-timeline-trigger
	>
		<Glyph name="history" class="size-4" />
		{#if pending_approval}<span
				class="bg-brand ring-popover absolute top-1.5 right-1.5 size-1.5 rounded-full ring-2"
				aria-hidden="true"
			></span>{/if}
	</Popover.Trigger>
	<Popover.Content
		align="end"
		class="w-[min(26rem,calc(100vw-1rem))] overflow-hidden p-0"
		data-record-timeline
	>
		<div class="flex items-center justify-between gap-2 border-b px-3 py-2">
			<p class="text-sm font-medium">{msg(fuselage, 'record.history')}</p>
			{#if can_scrub && viewing !== null}<button
					type="button"
					class="text-brand-text hover:bg-brand/10 focus-visible:ring-ring/40 rounded-md px-2 py-1 text-xs font-medium focus-visible:ring-2 focus-visible:outline-none"
					data-record-history-current
					onclick={() => onpick(null, null)}>{msg(fuselage, 'record.backToCurrent')}</button
				>{/if}
		</div>
		{#if open && (history !== null || decisions.length > 0)}
			{#if rootHistory.loading || loaded.loading}<p
					role="status"
					class="text-muted-foreground px-3 py-4 text-sm"
				>
					{msg(fuselage, 'record.historyLoading')}
				</p>
			{:else if rootHistory.error !== undefined || loaded.error !== undefined}<p
					role="alert"
					class="text-destructive px-3 py-4 text-sm"
				>
					{msg(fuselage, 'record.noHistory')}
				</p>
			{:else}
				{@const result = loaded.current ?? { list: [], partial: false, names: new Map() }}
				<div class="max-h-96 overflow-y-auto px-3 py-3" data-record-history-events>
					{#if result.partial}<p role="status" class="text-muted-foreground mb-2 text-xs">
							{msg(fuselage, 'record.historyPartial')}
						</p>{/if}
					<Timeline
						entries={merged(result)}
						label={msg(fuselage, 'record.history')}
						item={unfolded}
					/>
				</div>
			{/if}
		{/if}
	</Popover.Content>
</Popover.Root>
