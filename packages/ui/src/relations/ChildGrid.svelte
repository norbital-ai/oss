<!--
@component
A related-record grid with explicit child operations, original revisions and parent or independent saves.
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Json } from '../client/contract.js';
	import type { Page, Row, Values } from '../model/types.js';
	import type { PermissionScope } from '../record/types.js';
	import type { Col } from '../table/Table.svelte';
	/** The parent model and inverse relation, with an explicit save scope and optional display columns/filter. */
	type ChildGridProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The parent model. */
		of: string;
		/** The parent's child relation whose records the grid lists. */
		relation: string;
		/** The parent record's id; unset (a new parent) reads no rows. */
		id?: string;
		/**
		 * `'parent'` (the default inside a record): edits follow the enclosing record form's edit mode and save with the parent
		 * through its child contract. `'independent'` (the default on its own): the grid has its own Edit toggle and saves
		 * each child through the child model's own verbs.
		 */
		save?: 'parent' | 'independent';
		/** The child columns. Default: the contract's create and update columns, then every exposed field but the parent ref. */
		columns?: readonly Col<Row>[];
		/** A filter ANDed with the parent scope. */
		where?: Json;
		/** Whether new child rows may be added (`true` by default; `false` locks adding). */
		create?: boolean;
		/** Whether existing child rows may be deleted (`true` by default; `false` or a predicate locks deleting). */
		delete?: boolean | ((row: Row) => boolean);
	};
</script>

<script lang="ts">
	import { Effect } from 'effect';
	import type { Attachment } from 'svelte/attachments';
	import Icon from '../primitives/icon/iconify.svelte';
	import { fork } from '../effect/index.js';
	import { onDestroy, untrack } from 'svelte';
	import { useSectionHeading } from '../form/section.svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import { text_to_cells, watch as changes } from '../behaviors/index.js';
	import { toast } from '../toast/toast.svelte.js';
	import { fields_text } from '../kinds/kind.js';
	import { recordText } from '../kinds/record-text.js';
	import { FormState, use_record_controller } from '../form/form-state.svelte.js';
	import { changed, formSpec, locked } from '../form/draft.js';
	import { pendingUnload } from '../form/unload.js';
	import type { ChildOperation } from '../form/child-operations.js';
	import type { FormPurpose } from '../form/proposal.js';
	import { Button } from '../primitives/button/index.js';
	import { confirm_action } from '../primitives/dialog/confirm.js';
	import Sheet from '../primitives/sheet/sheet.svelte';
	import { ui_text } from '../primitives/utils.js';
	import Picker from '../kinds/picker.svelte';
	import { fuselage_of } from '../client/context.js';
	import { type Outcome } from '../client/contract.js';
	import { actOutcome } from '../actions/outcome.js';
	import { and } from '../filter/scope.js';
	import { msg, label } from '../text/messages.js';
	import { by_id, first_of, page_of, request_json } from '../read/request.js';
	import { mapped, queryState } from '../read/state.js';
	import ReadGate from '../read/ReadGate.svelte';
	import Table from '../table/Table.svelte';
	import ChildCell from './ChildCell.svelte';
	import { randomId } from '../utilities/url.js';
	import { use_held_changes } from '../approval/changed.svelte.js';
	import type { RowChange } from '../approval/row.js';
	const scope = use_record_controller(),
		owner = scope?.current;
	let {
		ctx,
		of,
		relation,
		id,
		save = scope === undefined ? 'independent' : 'parent',
		columns,
		where,
		create: allowCreate = true,
		delete: allowDelete = true
	}: ChildGridProps = $props();
	const canDeleteRow = (row: Row) =>
		typeof allowDelete === 'function' ? allowDelete(row) : allowDelete;
	const fuselage = $derived(fuselage_of(ctx)),
		kinds = $derived(ctx.ui.kinds);
	const contract = $derived(owner?.spec.children?.[relation]);
	const identity = $derived(contract ?? kinds.catalog?.[of]?.children?.[relation]);
	const model = $derived(identity?.model ?? '');
	const section = useSectionHeading();
	const heading = $derived(
		label(fuselage, of, relation, model === '' ? undefined : label(fuselage, model))
	);
	const repeated = $derived(section?.title?.trim().toLowerCase() === heading.trim().toLowerCase());
	const exposure = $derived(kinds.catalog?.[model]);
	const strategy = $derived(
		{
			parent: {
				create: contract?.create,
				update: contract?.update,
				delete: contract?.delete === true,
				link: contract?.link === true,
				unlink: contract?.unlink === true
			},
			independent: {
				create: id === undefined ? undefined : exposure?.create,
				update: exposure?.update,
				delete: exposure?.delete === true,
				link: exposure?.update?.columns.includes(identity?.parent ?? '') === true,
				unlink: exposure?.relations?.[identity?.parent ?? '']?.optional === true
			}
		}[save]
	);
	const permits = (
		permission: { allowed?: boolean; writable?: boolean; proposal: boolean } | null | undefined
	) =>
		permission !== null &&
		permission !== undefined &&
		(permission.allowed === true || permission.writable === true || permission.proposal);
	const fields = $derived(
		columns === undefined
			? [
					...new Set([
						...(contract?.create?.columns ?? []),
						...(contract?.update?.columns ?? []),
						...Object.keys(exposure?.fields ?? {}).filter((name) => name !== identity?.parent)
					])
				]
			: columns
					.map((column) => (typeof column === 'string' ? column : column.field))
					.filter(
						(name) =>
							exposure?.fields[name] !== undefined || exposure?.relations?.[name] !== undefined
					)
	);
	type ChildNotice = { readonly kind: 'error' | 'status'; readonly message: string };
	let after = $state<string | null>(null),
		independentEdit = $state(false),
		link = $state<Json>(null),
		notice = $state<ChildNotice | null>(null);
	const activeEdit = $derived(
		save === 'parent' ? owner?.mode === 'edit' || owner?.mode === 'create' : independentEdit
	);
	const editing = $derived(scope?.historical !== true && activeEdit);
	const request = $derived(
		id === undefined || identity === undefined
			? null
			: request_json({
					[model]: {
						where: and(where, { [identity.parent]: id }),
						fields: [
							...new Set([
								...fields,
								...fields.flatMap((field) => {
									const kind = exposure?.fields[field];
									return kind?.kind === 'money' &&
										typeof kind.currency === 'string' &&
										exposure?.fields[kind.currency]
										? [kind.currency]
										: [];
								}),
								identity.parent,
								'revision'
							])
						],
						limit: 25,
						after: after ?? undefined
					}
				})
	);
	// the saved parent the rows are edited through: its permission on this relation is theirs
	const parentId = $derived(
		save === 'parent' && owner?.spec.target.of === 'model' && owner.spec.target.mode === 'update'
			? owner.spec.target.id
			: undefined
	);
	const permissionScope = $derived<PermissionScope>(
		parentId === undefined ? true : { parent: { model: of, id: parentId, relation } }
	);
	const judged = $derived(
		request === null ? undefined : fuselage.permitted_query?.(request, permissionScope)
	);
	const reads = $derived(
		request === null
			? null
			: mapped(judged ?? fuselage.query(request), (answer) => page_of(answer, model))
	);
	const loaded = $derived(queryState(reads));
	const held = use_held_changes();
	/** The rows an open request has already taken out of this list: they stay in it, struck through, until it is decided. */
	const gone = $derived(
		loaded.kind !== 'ready' || identity === undefined
			? []
			: (held?.gone(model) ?? []).filter((row) => row[identity.parent] === id)
	);
	const rows = $derived(loaded.kind === 'ready' ? [...loaded.value.rows, ...gone] : []);
	type Draft = {
		form: FormState;
		row: Row;
		created: boolean;
		removed?: 'delete' | 'unlink';
	};
	const drafts = new SvelteMap<string, Draft>();
	let links = $state<ChildOperation[]>(
		untrack(
			() => owner?.children[relation]?.filter((operation) => operation.action === 'link') ?? []
		)
	);
	/** The record's form shows a proposal: this grid opens on what it does to these rows. */
	const proposing = untrack(() => save === 'parent' && owner?.purpose.kind === 'proposal');
	/** What the proposal does to rows this grid has not read yet: each joins its row once that is read. */
	let waiting = $state.raw<readonly Exclude<ChildOperation, { action: 'create' }>[]>([]);
	const linkedLabels = new SvelteMap<string, string>();
	let linkBusy = $state(false);
	let active = true;
	const uiText = ui_text();
	const text = $derived({
		pending_approval: msg(fuselage, 'form.pending_approval'),
		conflict: msg(fuselage, 'form.conflict'),
		unknown: msg(fuselage, 'form.unknown'),
		running: msg(fuselage, 'form.running'),
		t: uiText
	});
	onDestroy(() => {
		active = false;
	});
	/** The new rows a draft starts with: a restored draft's or a proposal's own, else a create form's values. */
	function seed(): void {
		if (owner === null || owner === undefined) return;
		const persisted = owner.restored
			? (owner.children[relation] ?? []).flatMap((operation) =>
					operation.action === 'create' ? [operation.values] : []
				)
			: owner.child_seeds(relation);
		for (const [index, values] of persisted.entries()) {
			const key = `draft:restored:${index}`;
			const entry = make(
				{
					id: key,
					...(id === undefined || identity === undefined ? {} : { [identity.parent]: id }),
					...values
				},
				true,
				key,
				proposing ? values : undefined
			);
			if (entry !== null) drafts.set(key, entry);
		}
	}
	untrack(() => {
		if (save !== 'parent' || owner === null || owner === undefined) return;
		for (const [key, form] of owner.child_forms) {
			if (!key.startsWith(`${relation}:`)) continue;
			const id = key.slice(relation.length + 1);
			const removed = owner.children[relation]?.find(
				(operation) =>
					(operation.action === 'delete' || operation.action === 'unlink') && operation.id === id
			);
			drafts.set(id, {
				form,
				row: { ...form.row, id },
				created: form.spec.target.of === 'model' && form.spec.target.mode === 'create',
				...(removed?.action === 'delete' || removed?.action === 'unlink'
					? { removed: removed.action }
					: {})
			});
		}
		if (proposing)
			waiting = (owner.children[relation] ?? []).flatMap((operation) =>
				operation.action === 'create' || operation.action === 'link' || drafts.has(operation.id)
					? []
					: [operation]
			);
		const already = [...owner.child_forms].some(
			([key, form]) =>
				key.startsWith(`${relation}:`) &&
				form.spec.target.of === 'model' &&
				form.spec.target.mode === 'create'
		);
		if (!already) seed();
	});
	const dirty = $derived(
		linkBusy ||
			links.length > 0 ||
			[...drafts.values()].some(
				(entry) =>
					entry.created || entry.removed !== undefined || entry.form.dirty || entry.form.pending
			)
	);
	function make(row: Row, created: boolean, key = row.id, proposed?: Values): Draft | null {
		const target = created ? 'create' : 'update';
		const selected = strategy[target];
		const catalog =
			exposure === undefined
				? undefined
				: {
						...exposure,
						...(save === 'parent' && target === 'update' && selected === undefined
							? { update: { columns: [] } }
							: selected === undefined
								? {}
								: { [target]: selected })
					};
		const spec = formSpec(model, catalog, target, created ? undefined : row.id);
		if (spec === null) return null;
		const inherited =
			created && owner !== null && owner !== undefined
				? Object.fromEntries(
						Object.entries(exposure?.fields ?? {})
							.filter(
								([name, kind]) =>
									kind.kind === 'currency' &&
									owner.spec.fields.some(
										(field) => field.name === name && field.kind.kind === 'currency'
									)
							)
							.map(([name]) => [name, owner.get(name)])
					)
				: {};
		const purpose: FormPurpose =
			proposed === undefined
				? { kind: 'save', draft: created ? undefined : owner?.child_storage_key(relation, key) }
				: { kind: 'proposal', values: proposed, children: {} };
		const form =
			save === 'parent'
				? (owner?.child_forms.get(`${relation}:${key}`) ??
					new FormState(
						spec,
						created ? null : row,
						created ? { ...inherited, ...row } : {},
						(acts, options) => fuselage.act(acts, options),
						text,
						(field) => locked(exposure?.fields ?? {}, row, exposure?.locks)(field),
						undefined,
						purpose
					))
				: new FormState(
						spec,
						created ? null : row,
						created ? { ...inherited, ...row } : {},
						(acts, options) => fuselage.act(acts, options),
						text,
						(field) => locked(exposure?.fields ?? {}, row, exposure?.locks)(field)
					);
		if (save === 'parent') owner?.child_forms.set(`${relation}:${key}`, form);
		form.mode = created ? 'create' : activeEdit ? 'edit' : 'view';
		if (save === 'independent')
			form.on_outcome((outcome) => {
				if (outcome.kind === 'committed') {
					notice = null;
				} else if (outcome.kind === 'pending_approval' || outcome.kind === 'running') {
					notice = {
						kind: 'status',
						message: outcome.kind === 'running' ? text.running : text.pending_approval
					};
				} else {
					notice = {
						kind: 'error',
						message: outcome.kind === 'refused' ? outcome.message : text.conflict
					};
				}
			});
		return { form, row, created };
	}
	changes(
		() => rows,
		() => {
			for (const row of rows) {
				const key = row.id,
					known = drafts.get(key),
					proposed = waiting.find((operation) => operation.id === key),
					entry =
						known ??
						make(row, false, key, proposed?.action === 'update' ? proposed.set : undefined);
				if (entry === null) continue;
				if (known === undefined && judged !== undefined) entry.form.expect_capabilities();
				entry.form.refresh(row);
				const removal = owner?.children[relation]?.find(
					(operation) =>
						(operation.action === 'delete' || operation.action === 'unlink') && operation.id === key
				);
				drafts.set(
					key,
					removal?.action === 'delete' || removal?.action === 'unlink'
						? { ...entry, removed: removal.action }
						: entry
				);
			}
			waiting = waiting.filter((operation) => !drafts.has(operation.id));
		}
	);
	// the rows' permissions follow them
	changes([() => rows, () => judged?.permissions.rows[model]], () => {
		const permissions = judged?.permissions.rows[model];
		for (const { id } of rows) {
			const permission = permissions?.[id];
			const form = drafts.get(id)?.form;
			if (permission !== undefined && form !== undefined) form.capabilities = permission;
		}
	});
	changes(
		() => judged?.permissions.error,
		(failure) => {
			if (failure !== undefined)
				notice = { kind: 'error', message: msg(fuselage, 'record.permissionsFailed') };
		}
	);
	changes(
		() => activeEdit,
		() => {
			for (const entry of drafts.values())
				if (!entry.created) {
					if (activeEdit) entry.form.edit();
					else entry.form.view();
				}
		}
	);
	function commands(): ChildOperation[] {
		return [
			...links,
			...waiting,
			...[...drafts].flatMap(([key, entry]): ChildOperation[] => {
				if (entry.created)
					return [
						{
							action: 'create',
							values: entry.form.writes(),
							...(entry.form.requesting_approval ? { proposal: true as const } : {})
						}
					];
				const revision = entry.form.revision;
				if (revision === undefined) return [];
				if (entry.removed !== undefined) {
					const capability =
						entry.removed === 'delete'
							? entry.form.capabilities?.delete
							: entry.form.capabilities?.fields[identity?.parent ?? ''];
					const proposal =
						capability?.proposal === true &&
						('allowed' in capability ? !capability.allowed : !capability.writable);
					return [
						{
							action: entry.removed,
							id: key,
							revision,
							...(proposal ? { proposal: true as const } : {})
						}
					];
				}
				const set = entry.form.writes();
				return Object.keys(set).length === 0
					? []
					: [
							{
								action: 'update',
								id: key,
								revision,
								set,
								...(entry.form.requesting_approval ? { proposal: true as const } : {})
							}
						];
			})
		];
	}
	/** Which rows `operations` add, link and take away; what they write is each row's own form's. */
	const outline = (operations: readonly ChildOperation[]) =>
		JSON.stringify(
			operations
				.flatMap((operation) => {
					if (operation.action === 'update') return [];
					return operation.action === 'create'
						? ['create']
						: [`${operation.action}:${operation.id}`];
				})
				.sort()
		);
	function queue(): void {
		if (save !== 'parent' || owner === null || owner === undefined) return;
		const operations = commands();
		const edited =
			!proposing ||
			outline(operations) !== outline(owner.opened_children(relation)) ||
			[...drafts.values()].some(
				({ form, created }) => form.edited || (created && form.purpose.kind === 'save')
			);
		if (edited) owner.queue_children(relation, operations);
		else owner.open_children(relation, operations);
	}
	changes(
		() => [
			links,
			waiting,
			[...drafts].map(([key, entry]) => [key, entry.removed, { ...entry.form.values }])
		],
		() => {
			if (contract !== undefined) queue();
		}
	);
	function reset() {
		const opened = proposing ? (owner?.opened_children(relation) ?? []) : [];
		links = opened.filter((operation) => operation.action === 'link');
		linkedLabels.clear();
		for (const [key, entry] of drafts) {
			if (entry.created) drafts.delete(key);
			else {
				entry.form.reset();
				const removal = opened.find(
					(operation) => operation.action !== 'create' && operation.id === key
				);
				drafts.set(key, {
					form: entry.form,
					row: entry.row,
					created: false,
					...(removal?.action === 'delete' || removal?.action === 'unlink'
						? { removed: removal.action }
						: {})
				});
				if (proposing) owner?.child_forms.set(`${relation}:${key}`, entry.form);
			}
		}
		if (proposing) seed();
	}
	if (owner !== null && owner !== undefined && untrack(() => save) === 'parent') {
		onDestroy(owner.on_reset(reset));
		onDestroy(
			owner.before_submit(() =>
				Effect.gen(function* () {
					const valid = yield* Effect.forEach(
						[...drafts.values()],
						(entry) => {
							if (entry.removed !== undefined && judged !== undefined) {
								const capability =
									entry.removed === 'delete'
										? entry.form.capabilities?.delete
										: entry.form.capabilities?.fields[identity?.parent ?? ''];
								return Effect.succeed(permits(capability));
							}
							return entry.form.dirty || entry.created
								? entry.form.prepare()
								: Effect.succeed(true);
						},
						{ concurrency: 'unbounded' }
					);
					queue();
					if (valid.some((value) => !value))
						notice = { kind: 'error', message: msg(fuselage, 'child.reviewDraft') };
					return valid.every(Boolean);
				})
			)
		);
		onDestroy(
			owner.before_outcome((outcome) => {
				if (outcome.kind === 'committed' || outcome.kind === 'pending_approval') {
					for (const entry of drafts.values()) entry.form.accept(outcome);
					reset();
				}
			})
		);
	}
	// a row taken out with its parent's save stays in place until then, struck through; one saved on its own is gone
	const displayed = $derived<readonly Row[]>([
		...rows
			.filter((row) => save === 'parent' || drafts.get(row.id)?.removed === undefined)
			.map((row) => (drafts.has(row.id) ? { ...drafts.get(row.id)?.form.row, id: row.id } : row)),
		...[...drafts].flatMap(([key, entry]) =>
			entry.created ? [{ ...entry.form.values, id: key }] : []
		)
	]);
	/** What a row's place in the list is about to be: this draft's own doing, a proposal's, or an open request's. */
	function changeOf(row: Row): RowChange | undefined {
		const entry = drafts.get(row.id);
		if (entry?.removed !== undefined) return 'removed';
		if (entry?.created === true)
			return entry.form.purpose.kind === 'proposal' ? 'added' : undefined;
		const op = held?.op(model, row.id);
		return op === 'create' ? 'added' : op === 'delete' ? 'removed' : undefined;
	}
	function add(): Draft | null {
		if (identity === undefined) return null;
		const key = `draft:${randomId()}`,
			entry = make({ id: key, ...(id === undefined ? {} : { [identity.parent]: id }) }, true, key);
		if (entry !== null) {
			drafts.set(key, entry);
			if (save === 'independent')
				entry.form.on_outcome((outcome) => {
					if (outcome.kind === 'committed' || outcome.kind === 'pending_approval')
						drafts.delete(key);
				});
		}
		return entry;
	}
	function parseChildPasteCell(
		field: string,
		raw: string
	): { ok: true; value: Json } | { ok: false } {
		const k = exposure?.fields[field];
		if (k === undefined) return { ok: false };
		const trimmed = raw.trim();
		if (trimmed === '') return k.optional === true ? { ok: true, value: null } : { ok: false };
		switch (k.kind) {
			case 'text':
			case 'date':
				return { ok: true, value: trimmed };
			case 'int': {
				const n = Number(trimmed.replaceAll(',', ''));
				return Number.isInteger(n) ? { ok: true, value: n } : { ok: false };
			}
			case 'decimal': {
				const clean = trimmed.replaceAll(',', '');
				return /^-?\d+(\.\d+)?$/.test(clean) ? { ok: true, value: clean } : { ok: false };
			}
			case 'money': {
				const clean = trimmed.replace(/[^0-9.-]/g, '');
				return /^-?\d+(\.\d+)?$/.test(clean) ? { ok: true, value: clean } : { ok: false };
			}
			case 'bool': {
				const lo = trimmed.toLowerCase();
				if (lo === 'true' || lo === 'yes' || lo === '1' || lo === '是')
					return { ok: true, value: true };
				if (lo === 'false' || lo === 'no' || lo === '0' || lo === '否')
					return { ok: true, value: false };
				return { ok: false };
			}
			case 'enum': {
				const match = k.values.find(
					(v) => v === trimmed || v.toLowerCase() === trimmed.toLowerCase()
				);
				return match !== undefined ? { ok: true, value: match } : { ok: false };
			}
			default:
				return { ok: false };
		}
	}
	function handleGridPaste(e: ClipboardEvent) {
		if (!editing || owner?.pending || e.defaultPrevented) return;
		const raw = e.clipboardData?.getData('text/plain') ?? '';
		if (raw === '') return;
		const matrix = text_to_cells(raw);
		if (matrix.length <= 1 && (matrix[0]?.length ?? 0) <= 1) return;
		const target = e.target instanceof Element ? e.target : null;
		const td = target?.closest('tbody td[data-column-cell]');
		const tr = td?.closest('tbody tr');
		const tbody = tr?.parentElement;
		if (!td || !tr || !tbody) return;
		const startRow = [...tbody.children].indexOf(tr);
		// The user may have reordered or hidden columns since the form was authored.
		const visibleCols = [...tr.querySelectorAll(':scope > td[data-column-cell]')].map(
			(cell) => cell.getAttribute('data-column-cell') ?? ''
		);
		const startField = td.getAttribute('data-column-cell') ?? '';
		const startCol = visibleCols.indexOf(startField);
		if (startRow < 0 || startCol < 0) return;
		e.preventDefault();
		const snapshot = [...displayed];
		let applied = 0;
		let appended = 0;
		for (let dr = 0; dr < matrix.length; dr++) {
			const srcRow = matrix[dr];
			if (srcRow === undefined || srcRow.length === 0) continue;
			let entry: Draft | null | undefined;
			const targetIndex = startRow + dr;
			if (targetIndex < snapshot.length) {
				const rowId = snapshot[targetIndex]?.id;
				entry = typeof rowId === 'string' ? drafts.get(rowId) : undefined;
			} else if (strategy.create !== undefined) {
				entry = add();
				if (entry !== null) appended++;
			}
			if (entry === null || entry === undefined || entry.removed !== undefined) continue;
			for (let dc = 0; dc < srcRow.length; dc++) {
				const fieldName = visibleCols[startCol + dc];
				const cellRaw = srcRow[dc];
				if (fieldName === undefined || cellRaw === undefined) continue;
				const field = entry.form.spec.fields.find((f) => f.name === fieldName);
				if (
					!field ||
					field.readonly ||
					entry.form.pending ||
					!entry.form.readable(fieldName) ||
					entry.form.locked(fieldName)
				)
					continue;
				const parsed = parseChildPasteCell(fieldName, cellRaw);
				if (parsed.ok) {
					entry.form.set(fieldName, parsed.value);
					applied++;
				}
			}
		}
		if (applied > 0) {
			const extra =
				appended > 0
					? appended === 1
						? msg(fuselage, 'child.pastedNewRowOne')
						: msg(fuselage, 'child.pastedNewRows', { n: appended })
					: '';
			toast.success(
				applied === 1
					? msg(fuselage, 'child.pastedOne', { extra })
					: msg(fuselage, 'child.pasted', { n: applied, extra })
			);
		}
	}
	/** Keeps a row its parent's save would have taken out. */
	function keep(key: string) {
		const entry = drafts.get(key);
		if (entry !== undefined && owner?.pending !== true)
			drafts.set(key, { form: entry.form, row: entry.row, created: entry.created });
	}
	function remove(key: string, action: 'delete' | 'unlink') {
		const entry = drafts.get(key);
		if (entry === undefined || entry.form.pending || (save === 'parent' && owner?.pending)) return;
		if (entry.created) {
			drafts.delete(key);
			return;
		}
		if (save === 'parent') {
			drafts.set(key, { ...entry, removed: action });
			return;
		}
		if (identity === undefined || entry.form.revision === undefined) return;
		entry.form.pending = true;
		fork(
			actOutcome(
				fuselage.act({
					[`${model}.${action === 'delete' ? 'delete' : 'update'}`]:
						action === 'delete'
							? [{ target: { id: key, revision: entry.form.revision } }]
							: [
									{
										target: { id: key, revision: entry.form.revision },
										set: { [identity.parent]: null }
									}
								]
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (outcome.kind === 'committed') drafts.set(key, { ...entry, removed: action });
						else if (outcome.kind === 'pending_approval' || outcome.kind === 'running') {
							notice = {
								kind: 'status',
								message: outcome.kind === 'running' ? text.running : text.pending_approval
							};
						} else {
							notice = {
								kind: 'error',
								message: outcome.kind === 'refused' ? outcome.message : text.conflict
							};
						}
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						entry.form.pending = false;
					})
				)
			),
			(error) => {
				notice = { kind: 'error', message: fuselage.t(error.message) };
			}
		);
	}
	// the picked record's permissions, asked once it is picked: Link waits for them
	const linking = $derived(
		typeof link === 'string' && model !== ''
			? fuselage.permitted_query?.(by_id(model, link), permissionScope)
			: undefined
	);
	const linkable = $derived(
		typeof link === 'string' ? linking?.permissions.rows[model]?.[link] : undefined
	);
	const linkJudging = $derived(
		linking !== undefined &&
			linkable === undefined &&
			linking.permissions.error === undefined &&
			linking.error === undefined &&
			(linking.current === undefined || first_of(linking.current, model) !== null)
	);
	function linkRow() {
		if (
			linkBusy ||
			owner?.pending ||
			typeof link !== 'string' ||
			identity === undefined ||
			(save === 'parent' ? owner === null || owner === undefined : id === undefined)
		)
			return;
		const selected = link,
			capabilities = linkable;
		linkBusy = true;
		fork(
			Effect.gen(function* () {
				const row = first_of(yield* fuselage.query(by_id(model, selected)), model);
				if (!active) return;
				if (row === null || typeof row['revision'] !== 'number') {
					notice = { kind: 'error', message: msg(fuselage, 'record.not_found') };
					return;
				}
				const writable = capabilities?.fields[identity.parent];
				if (capabilities !== undefined && !writable?.writable && !writable?.proposal) {
					notice = { kind: 'error', message: msg(fuselage, 'record.noAccess') };
					return;
				}
				if (row[identity.parent] != null) {
					notice = { kind: 'error', message: msg(fuselage, 'child.alreadyLinked') };
					return;
				}
				if (save === 'parent' && owner !== null && owner !== undefined) {
					linkedLabels.set(
						selected,
						(exposure?.record_label !== undefined
							? recordText(exposure, row)
							: fields_text(
									exposure?.fields ?? {},
									row,
									(exposure?.label ?? []).filter(
										(name) =>
											capabilities === undefined ||
											(capabilities !== null && Object.hasOwn(capabilities.fields, name))
									)
								)) || selected
					);
					links = [
						...links.filter(
							(operation) => operation.action === 'create' || operation.id !== selected
						),
						{
							action: 'link',
							id: selected,
							revision: row['revision'],
							...(writable?.writable !== true && writable?.proposal === true
								? { proposal: true as const }
								: {})
						}
					];
				} else {
					if (id === undefined) return;
					const outcome = yield* actOutcome(
						fuselage.act({ [`${model}.update`]: [{ target: row, set: { [identity.parent]: id } }] })
					);
					if (outcome.kind === 'running') {
						notice = { kind: 'status', message: text.running };
					} else if (outcome.kind !== 'committed' && outcome.kind !== 'pending_approval') {
						notice = {
							kind: 'error',
							message: outcome.kind === 'refused' ? outcome.message : text.conflict
						};
					}
				}
				link = null;
			}).pipe(
				Effect.catch((error) =>
					Effect.sync(() => {
						notice = { kind: 'error', message: fuselage.t(error.message) };
					})
				),
				Effect.ensuring(
					Effect.sync(() => {
						linkBusy = false;
					})
				)
			)
		);
	}
	const beforeUnload = pendingUnload(() => save === 'independent' && dirty);
	let compactCards = $state(false);
	let sheetRowId = $state<string | null>(null);
	const observeContainerWidth: Attachment<HTMLElement> = (el) => {
		const update = () => {
			const w = el.clientWidth;
			if (w <= 0) return;
			compactCards = w < 448;
		};
		update();
		const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
		observer?.observe(el);
		return () => observer?.disconnect();
	};
	const resolvedColumns = $derived(
		(columns ?? fields).map(
			(
				column
			): {
				readonly field: string;
				readonly label: string;
				readonly customCell: Exclude<Col<Row>, string>['cell'];
			} =>
				typeof column === 'string'
					? {
							field: column,
							label: model === '' ? column : label(fuselage, model, column),
							customCell: undefined
						}
					: {
							field: column.field,
							label:
								column.label ??
								(model === '' ? column.field : label(fuselage, model, column.field)),
							customCell: column.cell
						}
		)
	);
	const useRowSheet = $derived(resolvedColumns.length > 4);
	const sheetRow = $derived(
		sheetRowId === null ? undefined : displayed.find((r) => r.id === sheetRowId)
	);
	changes(
		() => sheetRow,
		(row) => {
			if (sheetRowId !== null && row === undefined) sheetRowId = null;
		}
	);
	const showRowSheetAction = $derived(compactCards && useRowSheet);
	const hasRowTrailing = $derived(
		(editing && save === 'parent') || (editing && showRowSheetAction)
	);
</script>

<svelte:window onbeforeunload={beforeUnload} />

{#snippet cell({ field: name, row }: { field: string; row: Row })}
	{@const entry = drafts.get(row.id)}
	{@const removed = changeOf(row) === 'removed'}
	{#if entry !== undefined}<ChildCell
			{ctx}
			form={entry.form}
			{name}
			readonly={!editing || removed}
			disabled={save === 'parent' && owner?.pending === true}
			pending_permissions={!entry.created &&
				!removed &&
				judged !== undefined &&
				entry.form.capabilities === undefined}
		/>{/if}
{/snippet}
{#snippet cardField(row: Row, col: (typeof resolvedColumns)[number], readOnlyOverride = false)}
	{@const entry = drafts.get(row.id)}
	{@const removed = changeOf(row) === 'removed'}
	{#if col.customCell !== undefined}
		<div class="flex min-w-0 flex-col gap-1" data-field={col.field}>
			<span class="text-muted-foreground text-xs font-medium">{col.label}</span>
			<div class="min-w-0 w-full">
				{@render col.customCell({ field: col.field, row, value: row[col.field] })}
			</div>
		</div>
	{:else if entry !== undefined}
		<ChildCell
			{ctx}
			form={entry.form}
			name={col.field}
			dense={false}
			readonly={readOnlyOverride || !editing || removed}
			disabled={save === 'parent' && owner?.pending === true}
			pending_permissions={!entry.created &&
				!removed &&
				judged !== undefined &&
				entry.form.capabilities === undefined}
		/>
	{/if}
{/snippet}
{#snippet operations({ row }: { row: Row })}
	{@const key = row.id}
	{@const entry = drafts.get(key)}
	{#if entry !== undefined}
		<div class="flex flex-wrap gap-1">
			{#if editing && changeOf(row) !== 'removed'}
				{#if entry.created || (canDeleteRow(row) && strategy.delete && permits(entry.form.capabilities?.delete))}<Button
						variant="ghost"
						disabled={entry.form.pending || owner?.pending === true}
						onclick={() => remove(key, 'delete')}>{msg(fuselage, 'child.delete')}</Button
					>{/if}
				{#if !identity?.owned && strategy.unlink && permits(entry.form.capabilities?.fields[identity?.parent ?? ''])}<Button
						variant="ghost"
						disabled={entry.form.pending || owner?.pending === true}
						onclick={() => remove(key, 'unlink')}>{msg(fuselage, 'child.unlink')}</Button
					>{/if}
			{/if}
		</div>
	{/if}
{/snippet}
{#snippet removeControl(row: Row)}
	{@const entry = drafts.get(row.id)}
	{@const action: 'delete' | 'unlink' | null =
		entry === undefined
			? null
			: entry.created
				? 'delete'
				: !identity?.owned &&
					  strategy.unlink &&
					  permits(entry.form.capabilities?.fields[identity?.parent ?? ''])
					? 'unlink'
					: canDeleteRow(row) && strategy.delete && permits(entry.form.capabilities?.delete)
						? 'delete'
						: null}
	{#if showRowSheetAction && editing && changeOf(row) !== 'removed'}
		<Button
			variant="ghost"
			size="icon"
			aria-label={msg(fuselage, 'record.edit')}
			title={msg(fuselage, 'record.edit')}
			data-child-row-sheet-trigger={row.id}
			disabled={owner?.pending === true}
			onclick={() => (sheetRowId = row.id)}
		>
			<Icon icon="lucide:maximize-2" class="size-3.5" aria-hidden="true" />
		</Button>
	{/if}
	{#if editing && entry?.removed !== undefined}
		<Button
			variant="ghost"
			size="icon"
			aria-label={uiText('undo')}
			title={uiText('undo')}
			disabled={owner?.pending === true}
			onclick={() => keep(row.id)}
		>
			<Icon icon="lucide:undo-2" class="size-3.5" aria-hidden="true" />
		</Button>
	{:else if editing && entry !== undefined && action !== null && changeOf(row) !== 'removed'}
		<Button
			variant="ghost"
			size="icon"
			aria-label={action === 'delete'
				? msg(fuselage, 'child.delete')
				: msg(fuselage, 'child.unlink')}
			disabled={entry.form.pending || owner?.pending === true}
			onclick={() => remove(row.id, action)}
		>
			<Icon icon="lucide:x" class="size-3.5" aria-hidden="true" />
			<span class="sr-only"
				>{action === 'delete' ? msg(fuselage, 'child.delete') : msg(fuselage, 'child.unlink')}</span
			>
		</Button>
	{/if}
{/snippet}

{#snippet table()}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="min-w-0" onpaste={handleGridPaste}>
		<Table
			{ctx}
			of={displayed}
			layout="grid"
			fit_content
			controlled
			embedded
			toolbar={false}
			row_trailing={hasRowTrailing ? removeControl : undefined}
			row_change={changeOf}
			columns={[
				...(columns ?? fields).map((column) =>
					typeof column === 'string'
						? {
								field: column,
								label: model === '' ? undefined : label(fuselage, model, column),
								cell
							}
						: {
								...column,
								label:
									column.label ?? (model === '' ? undefined : label(fuselage, model, column.field)),
								cell: column.cell ?? cell
							}
				),
				...(save === 'independent'
					? [
							{
								field: '__operations',
								label: msg(fuselage, 'child.actions'),
								cell: operations
							}
						]
					: [])
			]}
		/>
		{#if useRowSheet && sheetRow !== undefined}
			<Sheet
				open={true}
				title={heading}
				on_open_change={(open) => {
					if (!open) sheetRowId = null;
				}}
			>
				<div class="flex min-w-0 flex-col gap-3" data-child-card-sheet={sheetRow.id}>
					{#each resolvedColumns as col (col.field)}
						{@render cardField(sheetRow, col)}
					{/each}
				</div>
				{#snippet footer()}
					<div class="flex w-full items-center justify-end gap-2">
						<Button type="button" variant="default" onclick={() => (sheetRowId = null)}>
							{msg(fuselage, 'view.done')}
						</Button>
					</div>
				{/snippet}
			</Sheet>
		{/if}
	</div>
{/snippet}

<section
	{@attach observeContainerWidth}
	class="@container grid min-w-0 gap-1 md:gap-2"
	data-child-grid={relation}
	data-save-scope={save}
>
	<div
		class="flex min-h-7 flex-wrap items-center justify-between gap-2 pointer-coarse:min-h-9 has-[>h3.sr-only+div:empty]:hidden"
	>
		<h3 class={repeated ? 'sr-only' : 'min-w-0 text-sm font-semibold wrap-anywhere'}>{heading}</h3>
		<div class="ml-auto flex max-w-full flex-wrap items-center gap-1.5">
			{#if editing && allowCreate && strategy.create !== undefined}<Button
					variant="ghost"
					class="h-7 gap-1 px-2 text-xs pointer-coarse:text-xs"
					disabled={save === 'parent' && owner?.pending === true}
					onclick={add}
				>
					<Icon icon="lucide:plus" class="size-3.5" aria-hidden="true" />
					{msg(fuselage, 'child.add')}
				</Button>{/if}
			{#if save === 'independent' && !scope?.historical}<Button
					variant="outline"
					disabled={linkBusy || [...drafts.values()].some((entry) => entry.form.pending)}
					onclick={() => {
						const toggle = () => {
							if (independentEdit) reset();
							independentEdit = !independentEdit;
						};
						if (!independentEdit || ![...drafts.values()].some((entry) => entry.form.dirty))
							return toggle();
						fork(
							confirm_action({
								title: msg(fuselage, 'form.discardDraft'),
								confirm_label: msg(fuselage, 'form.discard'),
								cancel_label: msg(fuselage, 'record.cancel'),
								destructive: true
							}).pipe(
								Effect.tap((confirmed) =>
									Effect.sync(() => {
										if (confirmed) toggle();
									})
								)
							)
						);
					}}
					>{independentEdit ? msg(fuselage, 'record.cancel') : msg(fuselage, 'record.edit')}</Button
				>{/if}
		</div>
	</div>
	{#if identity === undefined}<p class="text-meta">
			{msg(fuselage, 'child.unavailable')}
		</p>
	{:else}
		{#if id !== undefined}<ReadGate {ctx} state={loaded} what={model}>{@render table()}</ReadGate
			>{:else}{@render table()}{/if}
		{#if loaded.kind === 'ready' && loaded.value.next !== null}<Button
				variant="outline"
				onclick={() => {
					if (loaded.kind === 'ready' && loaded.value.next !== null) after = loaded.value.next;
				}}>{msg(fuselage, 'child.next')}</Button
			>{/if}
		{#if editing && !identity.owned && strategy.link && (id !== undefined || (save === 'parent' && owner?.mode === 'create'))}<div
				class="flex items-center gap-2"
			>
				<Picker
					{ctx}
					of={model}
					value={typeof link === 'string' ? link : null}
					disabled={linkBusy || owner?.pending === true}
					on_change={(value) => {
						link = value;
					}}
				/><Button
					variant="outline"
					class="shrink-0"
					disabled={typeof link !== 'string' || linkBusy || owner?.pending === true || linkJudging}
					onclick={linkRow}>{msg(fuselage, 'child.link')}</Button
				>
			</div>{/if}
	{/if}
	{#if save === 'independent' && editing}
		<!-- the grid's one Save, below it: every edited or added row, never a Save per row -->
		{@const edited = [...drafts.values()].filter(
			(entry) => !entry.removed && (entry.created || entry.form.dirty)
		)}
		<div class="flex justify-end border-t pt-3" data-child-save>
			<Button
				disabled={edited.length === 0 || edited.some((entry) => !entry.form.can_save)}
				onclick={() =>
					fork(Effect.forEach(edited, (entry) => entry.form.submit(), { discard: true }))}
				>{msg(fuselage, 'record.save')}</Button
			>
		</div>
	{/if}
	{#if save === 'parent'}
		{#each links as operation}{#if operation.action !== 'create'}<p class="text-meta" role="status">
					{msg(fuselage, 'child.linkPending', {
						record: linkedLabels.get(operation.id) ?? msg(fuselage, 'child.record')
					})}
				</p>{/if}{/each}
	{/if}
	{#if notice}<p
			role={notice.kind === 'error' ? 'alert' : 'status'}
			class={notice.kind === 'error' ? 'text-destructive text-sm' : 'text-meta'}
		>
			{notice.message}
		</p>{/if}
	{#if scope?.historical}<p class="text-meta">
			{dirty ? msg(fuselage, 'child.retainedDrafts') : msg(fuselage, 'child.currentRows')}
		</p>{/if}
</section>
