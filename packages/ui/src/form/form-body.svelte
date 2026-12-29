<script lang="ts">
	import type { UiContext } from '../client/contract.js';
	// The mounted draft: built once its row is known, and handed to every `Field` below by context.
	import { Effect } from 'effect';
	import { fork } from '../effect/index.js';
	import { getContext, onDestroy, untrack } from 'svelte';
	import { watch } from '../behaviors/index.js';
	import Alert from '../primitives/alert/alert.svelte';
	import Button from '../primitives/button/button.svelte';
	import Spinner from '../primitives/spinner/spinner.svelte';
	import SteadyLabel from '../primitives/steady-label/steady-label.svelte';
	import { provideControls, ui_text } from '../primitives/utils.js';
	import { wideKind, type Fields } from '../kinds/kind.js';
	import { draftKey, locked, type FormSpec, type Row } from './draft.js';
	import { actorKeyOf } from './local-drafts.kernel.js';
	import { toast } from '../toast/toast.svelte.js';
	import Field from './field.svelte';
	import Problems from './problems.svelte';
	import Grid from '../layout/grid.svelte';
	import { follow_run } from '../runs/follow.js';
	import RunStatus from '../runs/RunStatus.svelte';
	import Section, { groupSections } from './section.svelte';
	import { fuselage_of } from '../client/context.js';
	import { record_reading } from '../record/reading.svelte.js';
	import { msg } from '../text/messages.js';
	import {
		FormState,
		provideForm,
		use_record_controller,
		type Act,
		type FieldDerive
	} from './form-state.svelte.js';
	import type { Value } from '../kinds/kind.js';
	import { confirm_action } from '../primitives/dialog/confirm.js';
	import type { FormProps } from './form.svelte';
	import { pendingUnload } from './unload.js';

	let {
		ctx,
		spec,
		record,
		values,
		model_fields,
		act,
		fields,
		sections,
		submit,
		readonly: asked,
		disabled: askedDisabled,
		on_outcome,
		on_reset,
		confirm,
		validate,
		create_id,
		derive,
		children,
		editors,
		viewers,
		actions,
		writes,
		size = 'fill'
	}: Pick<
		FormProps,
		| 'ctx'
		| 'sections'
		| 'submit'
		| 'readonly'
		| 'disabled'
		| 'on_outcome'
		| 'on_reset'
		| 'confirm'
		| 'validate'
		| 'children'
		| 'editors'
		| 'viewers'
		| 'actions'
		| 'writes'
		| 'size'
	> & {
		spec: FormSpec;
		record: Row | null;
		values: Row;
		model_fields: Fields;
		act: Act;
		fields?: readonly string[];
		create_id?: string;
		derive?: Readonly<Record<string, FieldDerive<Value> | undefined>>;
	} = $props();
	// an update the viewer may read but not make is readonly whatever the page asked. A form is a boundary: a create
	// sheet opened from inside a readonly form is not readonly.
	const scope = use_record_controller();
	const shared = scope?.current;
	const matching = untrack(
		() =>
			shared?.spec.target.of === 'model' &&
			spec.target.of === 'model' &&
			shared.spec.target.model === spec.target.model &&
			shared.spec.target.id === spec.target.id &&
			scope?.historical !== true
	);
	const submitOwner = getContext<
		| {
				add(entry: {
					readonly label: string | undefined;
					readonly writable: boolean;
					readonly disabled: boolean;
				}): () => void;
		  }
		| undefined
	>(Symbol.for('ui.record.form.submit'));
	const nativeSubmit = matching ? submitOwner : undefined;
	const controls = provideControls(
		() => ({
			readonly: spec.readonly === true || form.mode === 'view' || asked === true,
			disabled: askedDisabled === true
		}),
		true
	);
	const readonly = $derived(controls.readonly);
	const t = ui_text();
	const fuselage = $derived(fuselage_of(ctx));
	// svelte-ignore state_referenced_locally -- the key belongs to this mounted form
	const storageKey =
		scope?.historical === true ? undefined : draftKey(fuselage.actor, spec, values);
	// svelte-ignore state_referenced_locally -- a draft is built once per mount; a new row is a new form
	const localDraftTarget =
		scope?.historical === true || spec.target.of !== 'model'
			? undefined
			: spec.target.mode === 'create'
				? {
						actor: actorKeyOf(fuselage.actor),
						model: spec.target.model,
						kind: 'create' as const,
						id: 'default',
						prefill: values
					}
				: spec.target.id !== undefined
					? {
							actor: actorKeyOf(fuselage.actor),
							model: spec.target.model,
							kind: 'update' as const,
							id: spec.target.id,
							prefill: {}
						}
					: undefined;
	// svelte-ignore state_referenced_locally -- a draft is built once per mount; a new row is a new form
	const form =
		matching && shared != null
			? shared
			: new FormState(
					spec,
					record,
					values,
					act,
					{
						pending_approval: t('pending_approval'),
						conflict: t('conflict'),
						unknown: t('unknown'),
						running: t('running'),
						t
					},
					(field) => locked(model_fields, record, spec.locks)(field),
					(automation, input) => fuselage.run(automation, input),
					{
						kind: 'save',
						draft: storageKey,
						...(localDraftTarget === undefined ? {} : { local: localDraftTarget })
					}
				);
	if (matching) untrack(() => form.prefill(values));
	// a shared (RecordShell-owned) form takes this view's writes too: its one footer Save commits them
	if (!matching || untrack(() => writes) !== undefined)
		form.extra = () => (writes === undefined ? {} : fuselage.acts_of(writes()));
	$effect(() => {
		if (create_id !== undefined) form.create_id = create_id;
	});
	if (scope?.historical) form.mode = 'view';
	provideForm(form);
	onDestroy(form.add_validation(() => (readonly ? [] : (validate?.(form.row) ?? []))));
	$effect(() => {
		if (!derive) return;
		const cleanups: (() => void)[] = [];
		for (const [name, rule] of Object.entries(derive)) {
			if (rule !== undefined) cleanups.push(form.register_derive(name, rule));
		}
		return () => {
			for (const off of cleanups) off();
		};
	});
	$effect(() => {
		if (readonly) return;
		for (const name of form.derived_fields) form.sync_derived(name);
	});
	const needsCapabilities = $derived(
		!matching &&
			asked !== true &&
			!scope?.historical &&
			spec.target.of === 'model' &&
			spec.target.mode === 'update' &&
			spec.target.id !== undefined &&
			fuselage.permitted_query !== undefined
	);
	if (untrack(() => needsCapabilities)) form.expect_capabilities();
	// the record's permissions come with a live read of it
	const reading = record_reading(
		() => fuselage,
		() =>
			needsCapabilities && spec.target.of === 'model' && spec.target.id !== undefined
				? {
						of: spec.target.model,
						id: spec.target.id,
						queries: ctx.ui.kinds.catalog?.[spec.target.model]?.queries ?? []
					}
				: null
	);
	watch(
		() => [reading.permission, reading.permission_error, reading.state] as const,
		([permission, failure, state]) => {
			if (failure !== undefined || state.kind === 'error') {
				form.fail_capabilities();
				form.notice = { tone: 'danger', text: msg(fuselage, 'record.permissionsFailed') };
			} else if (state.kind === 'noAccess' || (state.kind === 'ready' && state.value === null))
				form.capabilities = null;
			else if (permission !== undefined) form.capabilities = permission;
		}
	);
	// the form may close before its start is admitted, so this receiver is never dropped and keeps the ctx it began with
	const page = untrack(() => ctx);
	if (!matching)
		form.on_outcome((outcome) => {
			if (outcome.kind === 'committed' && form.run !== null) follow_run(page, form.run);
		});
	onDestroy(form.on_outcome((outcome) => on_outcome?.(outcome)));
	onDestroy(form.on_reset(() => on_reset?.()));
	onDestroy(
		form.confirm_submit(() => {
			const asked = confirm?.({ values: form.values, before: form.base });
			return asked == null ? Effect.succeed(true) : confirm_action(asked);
		})
	);
	const update = $derived(spec.target.of === 'model' && spec.target.mode === 'update');
	// A matching record's standard controls belong to its fixed native footer; independent forms own their submit.
	const proposed = form.purpose.kind === 'proposal';
	const ownSubmit = $derived(!matching || (!update && nativeSubmit === undefined && !proposed));
	const exposure = $derived(
		spec.target.of === 'model' ? ctx.ui.kinds.catalog?.[spec.target.model] : undefined
	);
	function isWide(name: string) {
		const field = spec.fields.find((f) => f.name === name);
		return field ? wideKind(field.kind) : Boolean(exposure?.redacted?.[name]?.wide);
	}
	const isRedacted = (f: string) =>
		spec.target.of === 'model' &&
		spec.target.mode !== 'create' &&
		(exposure?.redacted?.[f] !== undefined ||
			(spec.fields.some((x) => x.name === f && !x.kind.hidden) && !form.readable(f)));
	const visible = $derived(
		(
			fields ?? [
				...spec.fields.map((f) => f.name),
				...(spec.target.of === 'model' && spec.target.mode !== 'create'
					? Object.keys(exposure?.redacted ?? {})
					: [])
			]
		).filter((f) => (form.readable(f) && spec.fields.some((x) => x.name === f)) || isRedacted(f))
	);
	// an update whose every field the row's state locks (a final state, `edit: 'none'`) has nothing to save
	const settled = $derived(
		update &&
			visible.every((f) => {
				const field = spec.fields.find((item) => item.name === f);
				return field === undefined || field.readonly || form.locked(f) || !form.readable(f);
			})
	);
	/** This form's own footer has the button that saves it. */
	const saves = $derived(!readonly && !settled && ownSubmit);
	watch(
		() => nativeSubmit,
		(owner) =>
			owner?.add({
				get label() {
					return submit;
				},
				get writable() {
					return !readonly && !settled;
				},
				get disabled() {
					return controls.disabled;
				}
			})
	);

	function send(e: SubmitEvent): void {
		e.preventDefault();
		if (readonly || controls.disabled) return;
		fork(form.submit());
	}
	const beforeUnload = pendingUnload(() => !readonly && form.pending);
</script>

<svelte:window onbeforeunload={beforeUnload} />

<form
	class={['flex min-w-0 flex-col', size === 'fill' ? 'h-full min-h-0' : 'shrink-0']}
	onsubmit={send}
	novalidate
	aria-busy={form.pending}
>
	{#if needsCapabilities && form.capabilities_state.status === 'loading'}
		<div role="status" aria-busy="true"><Spinner /></div>
	{:else}
		<div
			class="min-h-0 flex-1 overflow-auto pb-2 md:pb-4 has-[>[data-form-content]>[data-layout=split][data-size=fill]]:pb-0"
			data-form-body
		>
			<!-- a column the body's height bounds: open sections share it and scroll inside themselves -->
			<div class="flex h-full min-h-0 flex-col gap-1.5 md:gap-4" data-form-content>
				{#if form.capabilities_state.status === 'not_found'}<Alert variant="secondary"
						>{t('not_found')}</Alert
					>{/if}
				{#if children}
					{@render children(form)}
				{:else if sections && sections.length > 0}
					{#each groupSections(sections, visible, isWide) as g, i (g.section?.name ?? '')}
						{@const s = g.section}
						<Section
							first={i === 0}
							title={s?.title}
							icon={s?.icon}
							hint={s?.hint}
							name={s?.name}
							default_open={s?.default_open}
							summary={typeof s?.summary === 'function' ? s.summary(form.row) : s?.summary}
						>
							<!-- short fields flow across the width; a structured or long one spans its row (Field) -->
							<Grid
								minimum="compact"
								row_gap={s === undefined ? 'sm' : undefined}
								data-form-overview={s === undefined || undefined}
								data-generated-fields
								class={s === undefined ? undefined : 'max-md:gap-y-2'}
								>{#each g.names as name (name)}<Field
										{ctx}
										{name}
										editor={editors?.[name]}
										view={viewers?.[name]}
									/>{/each}</Grid
							>
						</Section>
					{/each}
				{:else}
					<Grid minimum="compact" data-generated-fields class="max-md:gap-y-2"
						>{#each visible as name (name)}<Field
								{ctx}
								{name}
								editor={editors?.[name]}
								view={viewers?.[name]}
							/>{/each}</Grid
					>
				{/if}
				<!-- what a save was refused for stands beside the buttons, where it moves nothing; without them it is told here -->
				{#if form.notice && (form.notice.tone === 'info' || proposed || (ownSubmit && !saves))}
					<Alert
						variant={form.notice.tone === 'danger' ? 'destructive' : form.notice.tone}
						role={form.notice.tone === 'danger' ? 'alert' : 'status'}
					>
						{fuselage.t(form.notice.text)}
					</Alert>
				{/if}
				{#if form.run !== null}<RunStatus
						{ctx}
						automation={form.run.automation}
						run={form.run}
					/>{:else if form.notice?.run !== undefined}<RunStatus
						{ctx}
						automation={spec.callable}
						run={form.notice.run}
					/>{/if}
			</div>
		</div>
		<!-- the action footer : a hairline above, unsaved changes said beside the buttons; none on a readonly form without
		     actions, nor on a proposal, whose host sends it -->
		{#if saves || (actions && !proposed)}<footer
				class="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t py-3"
				data-form-footer
			>
				{#if !readonly && update && form.dirty && !form.pending}<span
						class="text-meta min-w-0 flex-1 truncate"
						role="status">{t('unsaved')}</span
					>{/if}
				{@render actions?.(form)}
				{#if saves}<Problems {ctx} {form} opens />{/if}
				{#if !readonly && !update && ownSubmit}<Button
						variant="outline"
						disabled={form.pending || controls.disabled}
						onclick={() => form.reset()}>{t('clear')}</Button
					>{/if}
				{#if saves && form.can_save_draft && spec.target.of === 'model'}
					<Button
						type="button"
						variant="outline"
						disabled={form.pending ||
							controls.disabled ||
							(update && !form.dirty && !form.has_saved_draft)}
						data-form-save-draft
						onclick={() => {
							if (form.save_draft() !== null) toast.success(msg(fuselage, 'draft.saved'));
						}}>{t('saveAsDraft')}</Button
					>
				{/if}
				{#if saves}
					{@const idleSubmit = form.resubmitting
						? msg(fuselage, 'record.resubmit')
						: form.requesting_approval
							? t('requestApproval')
							: (submit ??
								(spec.target.of === 'automation'
									? msg(fuselage, 'run.start')
									: !update
										? t('create')
										: t('save')))}
					{@const pendingSubmit =
						spec.target.of === 'automation' ? msg(fuselage, 'run.starting') : t('saving')}
					<Button
						type="submit"
						disabled={!form.can_save || controls.disabled || (update && !form.dirty)}
					>
						{#if form.pending}<Spinner class="size-4" />{/if}<SteadyLabel
							text={form.pending ? pendingSubmit : idleSubmit}
							other={form.pending ? idleSubmit : pendingSubmit}
						/>
					</Button>
				{/if}
			</footer>{/if}
	{/if}
</form>
