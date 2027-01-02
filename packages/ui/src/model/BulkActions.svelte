<!--
@component
Contextual bulk record actions (`Edit`, `Delete`) rendered inside a view's selection footer or dock whenever rows are selected.
-->
<script lang="ts" generics="R extends object = Row">
	import { Effect, FiberSet } from 'effect';
	import type { Outcome, UiContext } from '../client/contract.js';
	import { fuselage_of, words_of } from '../client/context.js';
	import type { ActionGrant, ModelExposure } from '../kinds/context.js';
	import type { Value } from '../kinds/kind.js';
	import { initial, problems } from '../kinds/kind.js';
	import type { Row, Values } from './types.js';
	import {
		editableFields,
		editableRelations,
		type IdIn,
		type Toolbar,
		type ToolbarItem
	} from './ViewToolbar.svelte';
	import BulkRelation, { childFields, NO_LINKS, type Links } from './BulkRelation.svelte';
	import { attach, fork } from '../effect/index.js';
	import { by_id, first_of, page_of, request_json } from '../read/request.js';
	import { actOutcome, notify, outcomeText } from '../actions/outcome.js';
	import { fieldHumanizer, pathLabel } from '../filter/text.js';
	import { msg } from '../text/messages.js';
	import { watch } from '../behaviors/index.js';
	import { Button } from '../primitives/button/index.js';
	import Checkbox from '../primitives/checkbox/checkbox.svelte';
	import { confirm_action } from '../primitives/dialog/confirm.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import Icon from '../primitives/icon/icon-wrapper.svelte';
	import * as Popover from '../primitives/popover/index.js';
	import Spinner from '../primitives/spinner/spinner.svelte';
	import Tooltip from '../primitives/tooltip/tooltip.svelte';
	import { ui_text } from '../primitives/utils.js';
	import Editor from '../kinds/lazy-editor.svelte';
	import { toast } from '../toast/toast.svelte.js';

	let {
		ctx,
		model,
		catalog,
		config = {},
		selected,
		waiting = 0,
		on_settled
	}: {
		ctx: UiContext;
		model: string;
		catalog: { readonly [c: string]: ModelExposure };
		config?: Toolbar<R> | undefined;
		selected: readonly IdIn<R>[];
		/** How many of the selected a request waiting to be decided holds: nobody may change those. */
		waiting?: number;
		on_settled?: () => void;
	} = $props();

	const fuselage = $derived(fuselage_of(ctx));
	const words = $derived(words_of(ctx));
	const uiText = ui_text();
	const kinds = $derived(ctx.ui.kinds);
	const cfg = $derived(config === false ? null : (config ?? {}));
	const x = $derived(catalog[model] ?? kinds.catalog?.[model]);
	const fieldWords = $derived(fieldHumanizer(words));

	const editFields = $derived(editableFields(x));
	const editRelations = $derived(editableRelations(x));
	const hasEditable = $derived(editFields.length > 0 || editRelations.length > 0);
	const resolveGrant = (verb: 'update' | 'delete'): ActionGrant => {
		const explicit = x?.grants?.[verb];
		if (explicit !== undefined) {
			if (verb === 'update' && (explicit === 'allow' || explicit === 'conditional') && !hasEditable)
				return 'unsupported';
			return explicit;
		}
		if (verb === 'update') return x?.update !== undefined && hasEditable ? 'allow' : 'unsupported';
		return x?.delete === true ? 'allow' : 'unsupported';
	};
	const editGrant = $derived(resolveGrant('update'));
	const deleteGrant = $derived(resolveGrant('delete'));
	const activeBar = $derived(
		model !== '' && selected.length > 0 && cfg !== null && cfg.actions !== false
	);
	const selectionItems = $derived<readonly ToolbarItem<R>[]>(
		activeBar && Array.isArray(cfg?.actions)
			? cfg.actions.filter((item) => item.requires_selection === true)
			: []
	);
	const showEdit = $derived(activeBar);
	const showDelete = $derived(activeBar && cfg?.delete !== false);
	// an edit saves the selection whole, so one waiting record stops it; a delete takes each record by itself
	const editWaits = $derived(waiting > 0);
	const deleteWaits = $derived(waiting > 0 && waiting === selected.length);
	const canUpdate = $derived(
		showEdit && (editGrant === 'allow' || editGrant === 'conditional') && hasEditable && !editWaits
	);
	const canDelete = $derived(
		showDelete && (deleteGrant === 'allow' || deleteGrant === 'conditional') && !deleteWaits
	);
	const editTooltip = $derived(
		editGrant === 'denied'
			? msg(words, 'view.grantDeniedEdit')
			: editGrant === 'unsupported'
				? msg(words, 'view.grantUnsupportedEdit')
				: editWaits
					? msg(words, 'view.selectionWaiting', { n: waiting })
					: editGrant === 'conditional'
						? msg(words, 'view.grantConditional')
						: undefined
	);
	const deleteTooltip = $derived(
		deleteGrant === 'denied'
			? msg(words, 'view.grantDeniedDelete')
			: deleteGrant === 'unsupported'
				? msg(words, 'view.grantUnsupportedDelete')
				: deleteWaits
					? msg(words, 'view.selectionWaiting', { n: waiting })
					: deleteGrant === 'conditional'
						? msg(words, 'view.grantConditional')
						: undefined
	);

	let editOpen = $state(false);
	let editValues = $state<Values>({});
	let editLinks = $state<Readonly<Record<string, Links>>>({});
	let updateState = $state<
		{ state: 'idle' } | { state: 'pending' } | { state: 'failed'; message: string }
	>({
		state: 'idle'
	});
	let deleteState = $state<
		{ state: 'idle' } | { state: 'pending' } | { state: 'failed'; message: string }
	>({
		state: 'idle'
	});
	let actionPending = $state<Readonly<Record<string, true>>>({});

	const editParent = $derived(selected.length === 1 ? selected[0] : undefined);
	const editSet = $derived(
		Object.fromEntries<Value>([
			...editFields.flatMap<readonly [string, Value]>((field) =>
				Object.hasOwn(editValues, field.name) ? [[field.name, editValues[field.name] ?? null]] : []
			),
			...editRelations.flatMap<readonly [string, Value]>(({ name }) => {
				const links = editLinks[name];
				if (links === undefined) return [];
				const actions = Object.fromEntries(
					Object.entries(links).filter(
						([op, list]) => list.length > 0 && (op === 'create' || editParent !== undefined)
					)
				);
				return Object.keys(actions).length === 0 ? [] : [[name, actions]];
			})
		])
	);
	const editProblems = $derived(
		new Map([
			...editFields.flatMap((field) =>
				Object.hasOwn(editSet, field.name)
					? [...problems(field.kind, editSet[field.name], field.name, uiText)]
					: []
			),
			...editRelations.flatMap(({ name, child }) => {
				const fields = childFields(kinds.catalog, child);
				return (editLinks[name]?.create ?? []).flatMap((row, i) =>
					fields.flatMap((field) => [
						...problems(field.kind, row[field.name], `${name}.create.${i}.${field.name}`, uiText)
					])
				);
			})
		])
	);
	const editReady = $derived(
		canUpdate && Object.keys(editSet).length > 0 && editProblems.size === 0
	);
	const editorId = $props.id();

	watch(
		() => JSON.stringify([model, selected]),
		() => {
			editOpen = false;
			editValues = {};
			editLinks = {};
			updateState = { state: 'idle' };
			deleteState = { state: 'idle' };
			actionPending = {};
		}
	);

	function chooseEdit(field: (typeof editFields)[number], chosen: boolean) {
		editValues = chosen
			? { ...editValues, [field.name]: initial(field.kind) }
			: Object.fromEntries(Object.entries(editValues).filter(([name]) => name !== field.name));
	}

	function chooseLinks(name: string, chosen: boolean) {
		editLinks = chosen
			? { ...editLinks, [name]: NO_LINKS }
			: Object.fromEntries(Object.entries(editLinks).filter(([rel]) => rel !== name));
	}

	const ok = (o: Outcome) => o.kind === 'committed' || o.kind === 'pending_approval';
	const isOutcome = (value: unknown): value is Outcome =>
		typeof value === 'object' &&
		value !== null &&
		'kind' in value &&
		['committed', 'pending_approval', 'refused', 'conflict', 'unknown', 'running'].includes(
			String(value.kind)
		);
	function runSelectionItem(item: ToolbarItem<R>): void {
		if (fibers === null || actionPending[item.name]) return;
		const ids = [...selected];
		if (item.disabled?.(ids) != null) return;
		const owned = fibers;
		let result: Effect.Effect<unknown, Error> | void;
		try {
			result = item.run(ids);
		} catch (cause) {
			const message = cause instanceof Error ? errorMessage(cause) : String(cause);
			toast.error(message);
			return;
		}
		if (!Effect.isEffect(result)) return;
		actionPending = { ...actionPending, [item.name]: true };
		const work = result.pipe(
			Effect.tap((value) =>
				Effect.sync(() => {
					if (isOutcome(value)) {
						notify(words, value);
						if (ok(value)) on_settled?.();
					}
				})
			),
			Effect.catch((error) =>
				Effect.sync(() => {
					toast.error(errorMessage(error));
				})
			),
			Effect.ensuring(
				Effect.sync(() => {
					const { [item.name]: _done, ...rest } = actionPending;
					actionPending = rest;
				})
			),
			Effect.asVoid
		);
		fork(FiberSet.run(owned, work));
	}
	const stamp = $derived(x?.audit === false ? [] : ['revision']);
	const targetOf = (row: { readonly id: string; readonly [field: string]: Value }) => {
		const revision = row['revision'];
		return { id: row.id, ...(typeof revision === 'number' ? { revision } : {}) };
	};

	let fibers: FiberSet.FiberSet<void, never> | null = null;
	const lifetime = attach(() =>
		Effect.gen(function* () {
			const owned = yield* FiberSet.make<void, never>();
			fibers = owned;
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					if (fibers === owned) fibers = null;
				})
			);
			yield* Effect.never;
		})
	);

	const errorTag = (error: Error): string | undefined =>
		'_tag' in error && typeof error._tag === 'string' ? error._tag : undefined;

	function errorMessage(error: Error): string {
		const tag = errorTag(error);
		return tag === 'ActConflict'
			? outcomeText(words, { kind: 'conflict' })
			: tag === 'ActUnknown'
				? outcomeText(words, { kind: 'unknown' })
				: words.t(error.message);
	}

	function updateSelected() {
		if (!editReady || updateState.state === 'pending' || fibers === null) return;
		const target = [...selected];
		const set = editSet;
		const owned = fibers;
		updateState = { state: 'pending' };
		const work = Effect.suspend(() =>
			fuselage
				.query(
					request_json({
						[model]: { where: { id: { in: target } }, fields: stamp, limit: target.length }
					})
				)
				.pipe(
					Effect.flatMap((answer) => {
						const rows = page_of(answer, model)?.rows ?? [];
						return rows.length !== target.length
							? Effect.succeed<Outcome>({
									kind: 'refused',
									code: 'not_found',
									message: msg(words, 'record.not_found')
								})
							: actOutcome(
									fuselage.act({
										[`${model}.update`]: rows.map((row) => ({ target: targetOf(row), set }))
									})
								);
					})
				)
		).pipe(
			Effect.tap((outcome) =>
				Effect.sync(() => {
					notify(words, outcome);
					if (ok(outcome)) {
						editOpen = false;
						editValues = {};
						editLinks = {};
						updateState = { state: 'idle' };
						on_settled?.();
					} else if (outcome.kind === 'running') {
						updateState = { state: 'idle' };
					} else {
						updateState = { state: 'failed', message: outcomeText(words, outcome) };
					}
				})
			),
			Effect.catch((error) =>
				Effect.sync(() => {
					const message = errorMessage(error);
					toast.error(message);
					updateState = { state: 'failed', message };
				})
			),
			Effect.asVoid
		);
		fork(FiberSet.run(owned, work));
	}

	function remove() {
		if (!canDelete || deleteState.state === 'pending' || fibers === null) return;
		const target = [...selected];
		const owned = fibers;
		const verdict = fuselage.delete_verdict;
		const held =
			verdict === undefined
				? Effect.succeed(false)
				: verdict(model, target).pipe(
						Effect.map((v) => v === 'approve'),
						Effect.tapCause(Effect.logWarning)
					);
		fork(
			held.pipe(
				Effect.flatMap((approval) =>
					confirm_action({
						title:
							target.length === 1
								? msg(words, 'table.confirmDeleteOne')
								: msg(words, 'table.confirmDelete', { n: target.length }),
						body: msg(words, approval ? 'view.deleteApproval' : 'view.deleteBody'),
						confirm_label: msg(words, 'view.deleteButton'),
						cancel_label: msg(words, 'record.cancel'),
						destructive: true
					})
				),
				Effect.tap((confirmed) =>
					Effect.sync(() => {
						if (!confirmed || fibers === null) return;
						deleteState = { state: 'pending' };
						const saved = msg(words, 'view.deleted', { n: target.length });
						const work = Effect.forEach(target, (id) =>
							fuselage.query(by_id(model, id, stamp)).pipe(
								Effect.flatMap((answer) => {
									const row = first_of(answer, model);
									return row === null
										? Effect.succeed<Outcome>({
												kind: 'refused',
												code: 'not_found',
												message: msg(words, 'record.not_found')
											})
										: actOutcome(
												fuselage.act({ [`${model}.delete`]: [{ target: targetOf(row) }] })
											);
								})
							)
						).pipe(
							Effect.tap((outcomes) =>
								Effect.sync(() => {
									const kept = outcomes.filter((o) => !ok(o)).length;
									if (kept > 0 && kept < outcomes.length) on_settled?.();
								})
							),
							Effect.map((outcomes): Outcome => {
								const kept = outcomes.filter((o) => !ok(o));
								const first = kept[0];
								if (first === undefined)
									return (
										outcomes.find((o) => o.kind === 'pending_approval') ?? {
											kind: 'committed',
											output: null,
											records: []
										}
									);
								return {
									kind: 'refused',
									code: 'kept',
									message: msg(words, 'view.deleteKept', {
										deleted: outcomes.length - kept.length,
										kept: kept.length,
										reason: outcomeText(words, first)
									})
								};
							}),
							Effect.tap((outcome) =>
								Effect.sync(() => {
									notify(words, outcome, saved);
									if (ok(outcome)) {
										deleteState = { state: 'idle' };
										on_settled?.();
									} else if (outcome.kind === 'running') {
										deleteState = { state: 'idle' };
									} else {
										deleteState = { state: 'failed', message: outcomeText(words, outcome) };
									}
								})
							),
							Effect.catch((error) =>
								Effect.sync(() => {
									const message = errorMessage(error);
									toast.error(message);
									deleteState = { state: 'failed', message };
								})
							),
							Effect.asVoid
						);
						fork(FiberSet.run(owned, work));
					})
				),
				Effect.catch((error) =>
					Effect.sync(() => {
						const message = errorMessage(error);
						toast.error(message);
						deleteState = { state: 'failed', message };
					})
				)
			)
		);
	}
</script>

<span hidden {@attach lifetime}></span>
{#if showEdit || showDelete || selectionItems.length > 0}
	<span class="inline-flex shrink-0 items-center gap-1.5" data-bulk-actions>
		{#each selectionItems as item (item.name)}
			{@const blocked = item.disabled?.([...selected]) ?? null}
			{@const busy = Boolean(actionPending[item.name])}
			<Button
				variant="outline"
				class="h-7 shrink-0 gap-1 px-2 text-xs pointer-coarse:h-9 pointer-coarse:px-2.5"
				aria-label={item.name}
				aria-busy={busy}
				disabled={blocked !== null || busy}
				hint={item.description}
				disabled_message={blocked ?? undefined}
				data-bulk-action={item.name}
				onclick={() => runSelectionItem(item)}
			>
				{#if busy}<Spinner class="size-3" label={msg(words, 'view.running')} />{:else}<Icon
						name={item.icon}
						class="size-3.5 shrink-0"
					/>{/if}
				<span class="hidden @[20rem]/acts:inline">{item.name}</span>
			</Button>
		{/each}
		{#if showEdit}
			{#if canUpdate}
				<Popover.Root
					bind:open={editOpen}
					on_open_change={(open) => {
						if (open) {
							editValues = {};
							editLinks = {};
							updateState = { state: 'idle' };
						}
					}}
				>
					<Popover.Trigger>
						{#snippet child({ props: popoverProps })}
							{#if editTooltip !== undefined}
								<Tooltip text={editTooltip}>
									{#snippet trigger({ props: tipProps })}
										<Button
											{...tipProps}
											{...popoverProps}
											variant="outline"
											class="h-7 shrink-0 gap-1 border-dashed px-2 text-xs pointer-coarse:h-9 pointer-coarse:px-2.5"
											aria-label={msg(words, 'view.editSelected')}
											aria-busy={updateState.state === 'pending'}
											disabled={updateState.state === 'pending'}
											data-bulk-edit
											data-grant={editGrant}
										>
											{#if updateState.state === 'pending'}<Spinner
													class="size-3"
													label={msg(words, 'view.running')}
												/>{:else}<Glyph name="pencil" class="size-3.5" />{/if}
											<span class="hidden @[27rem]/acts:inline"
												>{msg(words, 'view.editButton')}</span
											>
										</Button>
									{/snippet}
								</Tooltip>
							{:else}
								<Button
									{...popoverProps}
									variant="outline"
									class="h-7 shrink-0 gap-1 px-2 text-xs pointer-coarse:h-9 pointer-coarse:px-2.5"
									aria-label={msg(words, 'view.editSelected')}
									aria-busy={updateState.state === 'pending'}
									disabled={updateState.state === 'pending'}
									data-bulk-edit
									data-grant={editGrant}
								>
									{#if updateState.state === 'pending'}<Spinner
											class="size-3"
											label={msg(words, 'view.running')}
										/>{:else}<Glyph name="pencil" class="size-3.5" />{/if}
									<span class="hidden @[27rem]/acts:inline">{msg(words, 'view.editButton')}</span>
								</Button>
							{/if}
						{/snippet}
					</Popover.Trigger>
					<Popover.Content
						side="top"
						align="start"
						class="max-h-[min(65dvh,32rem)] w-[min(24rem,calc(100vw-1rem))] overflow-y-auto p-3"
						data-bulk-edit-panel
					>
						<form
							class="grid gap-3"
							data-bulk-update
							onsubmit={(event) => {
								event.preventDefault();
								if (event.currentTarget.querySelector('[aria-invalid="true"]') === null)
									updateSelected();
							}}
						>
							<div class="grid gap-0.5">
								<p class="text-foreground text-sm font-medium">{msg(words, 'view.editSelected')}</p>
								<p class="text-meta" data-bulk-update-count>
									{msg(words, 'view.editSelectedSummary', { n: selected.length })}
								</p>
							</div>
							{#each editFields as field (field.name)}
								{@const chosen = Object.hasOwn(editValues, field.name)}
								<div class="grid min-w-0 gap-1.5" data-bulk-update-field={field.name}>
									<div class="flex min-h-11 items-center gap-2 text-sm font-medium @xl:min-h-8">
										<Checkbox
											id={`${editorId}-${field.name}-choose`}
											checked={chosen}
											disabled={updateState.state === 'pending'}
											on_checked_change={(checked) => chooseEdit(field, checked)}
											data-bulk-update-choose={field.name}
										/>
										<label
											class="flex min-h-11 flex-1 items-center @xl:min-h-8"
											for={`${editorId}-${field.name}-choose`}
											id={`${editorId}-${field.name}-label`}
										>
											{field.kind.label ?? pathLabel(catalog, model, field.name, fieldWords)}
										</label>
									</div>
									{#if chosen}
										<label class="sr-only" for={`${editorId}-${field.name}`}
											>{field.kind.label ??
												pathLabel(catalog, model, field.name, fieldWords)}</label
										>
										<Editor
											{ctx}
											kind={field.kind}
											value={editValues[field.name] ?? null}
											on_change={(value) => (editValues = { ...editValues, [field.name]: value })}
											name={field.name}
											id={`${editorId}-${field.name}`}
											labelledby={`${editorId}-${field.name}-label`}
											row={editSet}
											relation={field.relation}
											errors={editProblems}
											disabled={updateState.state === 'pending'}
										/>
										{#if field.kind.optional}
											<Button
												type="button"
												variant="ghost"
												class="justify-self-start"
												disabled={updateState.state === 'pending'}
												onclick={() => (editValues = { ...editValues, [field.name]: null })}
											>
												{msg(words, 'view.clearValue')}
											</Button>
										{/if}
										{#if editProblems.get(field.name)}
											<p role="alert" class="text-destructive text-xs">
												{words.t(editProblems.get(field.name) ?? '')}
											</p>
										{/if}
									{/if}
								</div>
							{/each}
							{#each editRelations as { name, child } (name)}
								{@const chosen = Object.hasOwn(editLinks, name)}
								<div class="grid min-w-0 gap-1.5" data-bulk-update-field={name}>
									<div class="flex min-h-11 items-center gap-2 text-sm font-medium @xl:min-h-8">
										<Checkbox
											id={`${editorId}-${name}-choose`}
											checked={chosen}
											disabled={updateState.state === 'pending'}
											on_checked_change={(checked) => chooseLinks(name, checked)}
											data-bulk-update-choose={name}
										/>
										<label
											class="flex min-h-11 flex-1 items-center @xl:min-h-8"
											for={`${editorId}-${name}-choose`}
										>
											{pathLabel(catalog, model, name, fieldWords)}
										</label>
									</div>
									{#if chosen}
										<BulkRelation
											{ctx}
											{name}
											{child}
											parent_id={editParent}
											value={editLinks[name] ?? NO_LINKS}
											on_change={(next) => (editLinks = { ...editLinks, [name]: next })}
											id={`${editorId}-${name}`}
											errors={editProblems}
											disabled={updateState.state === 'pending'}
										/>
									{/if}
								</div>
							{/each}
							{#if updateState.state === 'failed'}
								<p role="alert" class="text-destructive text-xs" data-bulk-error>
									{updateState.message}
								</p>
							{/if}
							<Button
								type="submit"
								class="justify-self-end"
								disabled={!editReady || updateState.state === 'pending'}
								aria-busy={updateState.state === 'pending'}
								data-bulk-update-submit
							>
								{#if updateState.state === 'pending'}<Spinner
										label={msg(words, 'view.running')}
									/>{/if}
								{msg(words, 'view.applySelected', { n: selected.length })}
							</Button>
						</form>
					</Popover.Content>
				</Popover.Root>
			{:else}
				<Tooltip text={editTooltip}>
					{#snippet trigger({ props })}
						<span {...props} class="inline-flex">
							<Button
								variant="outline"
								class="text-muted-foreground h-7 shrink-0 gap-1 px-2 text-xs opacity-50 pointer-coarse:h-9 pointer-coarse:px-2.5"
								aria-label={msg(words, 'view.editSelected')}
								disabled
								data-bulk-edit
								data-grant={editGrant}
							>
								<Glyph name="pencil" class="size-3.5" />
								<span class="hidden @[27rem]/acts:inline">{msg(words, 'view.editButton')}</span>
							</Button>
						</span>
					{/snippet}
				</Tooltip>
			{/if}
		{/if}
		{#if showDelete}
			{#if canDelete}
				{#if deleteTooltip !== undefined}
					<Tooltip text={deleteTooltip}>
						{#snippet trigger({ props })}
							<Button
								{...props}
								variant="outline"
								class="border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive h-7 shrink-0 gap-1 border-dashed px-2 text-xs pointer-coarse:h-9 pointer-coarse:px-2.5"
								aria-label={msg(words, 'table.delete')}
								aria-busy={deleteState.state === 'pending'}
								disabled={deleteState.state === 'pending'}
								data-bulk-delete
								data-grant={deleteGrant}
								data-status={deleteState.state === 'idle' ? undefined : deleteState.state}
								onclick={remove}
							>
								{#if deleteState.state === 'pending'}<Spinner
										class="size-3"
										label={msg(words, 'view.running')}
									/>{:else}<Glyph name="trash" class="size-3.5" />{/if}
								<span class="hidden @[27rem]/acts:inline">{msg(words, 'view.deleteButton')}</span>
							</Button>
						{/snippet}
					</Tooltip>
				{:else}
					<Button
						variant="outline"
						class="border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15 hover:text-destructive h-7 shrink-0 gap-1 px-2 text-xs pointer-coarse:h-9 pointer-coarse:px-2.5"
						aria-label={msg(words, 'table.delete')}
						aria-busy={deleteState.state === 'pending'}
						disabled={deleteState.state === 'pending'}
						data-bulk-delete
						data-grant={deleteGrant}
						data-status={deleteState.state === 'idle' ? undefined : deleteState.state}
						onclick={remove}
					>
						{#if deleteState.state === 'pending'}<Spinner
								class="size-3"
								label={msg(words, 'view.running')}
							/>{:else}<Glyph name="trash" class="size-3.5" />{/if}
						<span class="hidden @[27rem]/acts:inline">{msg(words, 'view.deleteButton')}</span>
					</Button>
				{/if}
			{:else}
				<Tooltip text={deleteTooltip}>
					{#snippet trigger({ props })}
						<span {...props} class="inline-flex">
							<Button
								variant="outline"
								class="text-muted-foreground h-7 shrink-0 gap-1 px-2 text-xs opacity-50 pointer-coarse:h-9 pointer-coarse:px-2.5"
								aria-label={msg(words, 'table.delete')}
								disabled
								data-bulk-delete
								data-grant={deleteGrant}
							>
								<Glyph name="trash" class="size-3.5" />
								<span class="hidden @[27rem]/acts:inline">{msg(words, 'view.deleteButton')}</span>
							</Button>
						</span>
					{/snippet}
				</Tooltip>
			{/if}
		{/if}
		{#if deleteState.state === 'failed'}
			<span role="alert" class="text-destructive text-xs" data-bulk-delete-error>
				{deleteState.message}
			</span>
		{/if}
	</span>
{/if}
