<!--
@component
One field of the enclosing `Form` by name: its label, help, the kind's editor (or an `editor` snippet) and its error.
Readonly, it is a label over the value as copyable text (or a `view` snippet): no field chrome, and no `editor` snippet.
A value an open request changed, or a proposal would, stands beside the one it replaces, struck through.
@example
<Field {ctx} name="email" />
-->
<script lang="ts" module>
	import type { UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import { required, wideKind, type Value, type Kind } from '../kinds/kind.js';

	/** What a `Field editor` snippet receives: the field's value and kind, typed by context in the generated alias. */
	export type FieldEditor = {
		value: Value;
		kind: Kind;
		name: string;
		disabled: boolean;
		error?: string;
		on_change(next: Value): void;
		/** The id the field's label points at: give it to the control the snippet renders, so it is named by the label. */
		id: string;
		/** The enclosing form: a custom editor reads sibling fields (a schema version, a currency) through it. */
		form: FormState;
	};
	/** What a `Field view` snippet receives. */
	export type FieldView = Pick<FieldEditor, 'value' | 'kind' | 'name' | 'id'>;
	/**
	 * One field of the enclosing `Form`, by its exposed name. Without an `editor` it renders the kind's editor;
	 * `address` names the text field a `point` field's geocoded address is written to.
	 */
	export type FieldProps = {
		/** The page context (`ctx`), passed whole. */
		ctx: UiContext;
		/** The field's exposed name in the enclosing `Form`'s model. */
		name: string;
		/** The label. Default: the field's catalogue label. */
		label?: string | undefined;
		/** The field's description: an info button beside the label, never text under the control. */
		help?: string;
		/** A custom editor in place of the kind's, given the value, an `on_change` and the label's `id`; unused while readonly. */
		editor?: Snippet<[FieldEditor]>;
		/** Renders the value when the field is readonly, in place of the kind's display (a value shaped by another record's schema, say). */
		view?: Snippet<[FieldView]>;
		/** A `point` field only: the text field its geocoded address is written to. */
		address?: string;
		/** Spans its grid's whole row. Default: a structured, long or custom-datatype field does. */
		wide?: boolean;
		/**
		 * `true` keeps this field read-only while its `Form` edits (shown as its value, never saved from here):
		 * `<Field name="reference" readonly />`. It only adds: `false` never lifts an enclosing readonly form, and a field
		 * the viewer cannot write (no update grant, a state lock) is readonly whatever this says.
		 */
		readonly?: boolean;
		/** Overrides the enclosing `Form`: the editor stays, muted and inert. */
		disabled?: boolean;
		/** A table cell keeps its accessible field name while the column heading supplies its visible label. */
		dense?: true;
		/** This field's derived value. Use the `Form`'s `derive` when the field may unmount inside a collapsed section. */
		derive?: FieldDerive<Value>;
	};
</script>

<script lang="ts">
	import { provideControls, provideFieldControl, ui_text } from '../primitives/utils.js';
	import Glyph from '../primitives/icon/Glyph.svelte';
	import Editor from '../kinds/editor.svelte';
	import FieldControl from './field-control.svelte';
	import Show, { type Former } from '../kinds/show.svelte';
	import Changed from '../kinds/changed.svelte';
	import CellValue from '../cell/Value.svelte';
	import { equal_json } from '@norbital-ai/store/kind';
	import { use_held_changes } from '../approval/changed.svelte.js';
	import {
		use_form,
		use_record_controller,
		type FieldDerive,
		type FormState
	} from './form-state.svelte.js';
	import { claimSectionField } from './section.svelte';
	import { fuselage_of } from '../client/context.js';
	import { translation } from '../i18n.js';
	import { use_field_label, use_field_help } from '../model/context.js';

	let {
		ctx,
		name,
		label,
		help,
		editor,
		view,
		address,
		wide: askedWide,
		readonly,
		disabled,
		dense,
		derive
	}: FieldProps = $props();
	const form = use_form();
	const recordScope = use_record_controller();
	const backgroundSaving = $derived(
		recordScope?.auto_save === true && recordScope.current === form
	);
	// svelte-ignore state_referenced_locally -- a field's name is fixed for its life
	claimSectionField(name);
	const t = ui_text();
	const fuselage = $derived(fuselage_of(ctx));
	const fieldLabel = use_field_label(() => ctx);
	const field_help = use_field_help(() => ctx);
	const errors = $derived(form?.field_errors);
	const rawError = $derived(errors?.get(name));
	const error = $derived(rawError === undefined ? undefined : fuselage.t(rawError));
	const field = $derived(form?.spec.fields.find((f) => f.name === name));
	const exposure = $derived(
		form?.spec.target.of === 'model' ? ctx.ui.kinds.catalog?.[form.spec.target.model] : undefined
	);
	const redactedMeta = $derived(
		form?.spec.target.of === 'model' && form.spec.target.mode !== 'create'
			? exposure?.redacted?.[name]
			: undefined
	);
	const redacted = $derived(
		form !== undefined &&
			form.spec.target.of === 'model' &&
			form.spec.target.mode !== 'create' &&
			(redactedMeta !== undefined ||
				(field !== undefined && !field.kind.hidden && !form.readable(name)))
	);
	// derived from the field's kind as this write mode exposes it (a relation's `optional`, a host-filled create column):
	// a box always holds a value
	const mandatory = $derived(
		field !== undefined && required(field.kind) && field.kind.kind !== 'bool'
	);
	const id = $props.id();
	// a structure, a map, code, long text or a custom datatype's editor takes its grid's whole row (short fields flow
	// beside each other), and is a large control: it may hold a section alone
	const wide = $derived(
		askedWide ?? (field !== undefined ? wideKind(field.kind) : Boolean(redactedMeta?.wide))
	);
	// svelte-ignore state_referenced_locally -- a field's editor snippet is fixed for its life
	if (editor) provideFieldControl(() => `${id}-${name}`);
	// what the engine knows the viewer cannot write is a floor no prop lifts (nor does it lift an enclosing readonly); a
	// manual save in flight holds every editor, while background auto-save keeps controls interactive and focused
	const controls = provideControls(() => ({
		readonly:
			form !== undefined &&
			(form.spec.readonly === true || field?.readonly === true || form.locked(name))
				? true
				: readonly,
		disabled: form?.pending === true && !backgroundSaving ? true : disabled
	}));
	$effect(() => {
		if (form === undefined || derive === undefined) return;
		return form.register_derive(name, derive);
	});
	const deriveState = $derived(form?.derive_state(name));
	/** The saved text in the reader's language: none beside a text being changed, or one written in that language. */
	const translated = $derived(
		form === undefined || dense || form.field_dirty(name)
			? undefined
			: translation(form.row['$i18n'], name, fuselage.locale)
	);
	const held = use_held_changes();
	/** The stored record this form shows; none for a new one, or a past version of it. */
	const stored = $derived(
		form?.spec.target.of === 'model' &&
			form.spec.target.mode === 'update' &&
			recordScope?.historical !== true
			? form.spec.target
			: undefined
	);
	const asked = $derived(
		form === undefined || stored?.id === undefined
			? undefined
			: held?.was(stored.model, stored.id, name, form.row)
	);
	/** The value this one replaces: what a request changed it from, or what a proposal would. */
	const was = $derived.by((): Former | undefined => {
		if (form === undefined || stored === undefined) return undefined;
		const former =
			asked ??
			(form.purpose.kind === 'proposal'
				? { value: form.base[name] ?? null, row: { ...form.row, ...form.base } }
				: undefined);
		return former === undefined || equal_json(former.value, form.get(name)) ? undefined : former;
	});
	const told = $derived.by(() => {
		const op = stored?.id === undefined ? undefined : held?.op(stored.model, stored.id);
		return op === undefined
			? undefined
			: op !== 'update'
				? 'row'
				: asked === undefined
					? undefined
					: 'field';
	});
	const drawn = $derived(
		told === undefined || stored?.id === undefined
			? undefined
			: held?.draws(stored.model, stored.id, told === 'field' ? name : undefined)
	);
	const derivedControl = $derived.by(() => {
		if (form === undefined || deriveState === undefined || deriveState.status === 'inactive')
			return undefined;
		const isTracking = deriveState.status === 'tracking';
		const statusHint = isTracking ? t('deriveTrackingHint') : t('deriveManualHint');
		const tooltip = deriveState.source ? `${deriveState.source}\n${statusHint}` : statusHint;
		const labelText = isTracking
			? deriveState.source
				? `${t('detachDerived')} (${deriveState.source})`
				: t('detachDerived')
			: deriveState.source
				? `${t('reattachDerived')} (${deriveState.source})`
				: t('reattachDerived');
		return {
			tracking: isTracking,
			tooltip,
			label: labelText,
			toggle: () => form.toggle_derive(name)
		};
	});
</script>

{#snippet beside()}
	{#if translated !== undefined}
		<p class="text-meta flex min-w-0 items-start gap-1.5" data-field-translation>
			<Glyph name="languages" class="mt-0.5 size-3.5 shrink-0" />
			<span class="sr-only">{t('translated')}</span>
			<span class="min-w-0 wrap-anywhere whitespace-pre-wrap">{translated}</span>
		</p>
	{/if}
{/snippet}

{#snippet authored(kind: Kind, value: Value, valueId: string)}{@render view?.({
		value,
		kind,
		name,
		id: valueId
	})}{/snippet}
{#snippet former()}
	{#if was && field}
		{#if view}{@render authored(field.kind, was.value, `${id}-${name}-was`)}
		{:else if field.relation}<Show
				{ctx}
				readonly
				dense
				kind={field.kind}
				value={was.value}
				{name}
				row={was.row}
				relation={field.relation}
			/>
		{:else}<CellValue
				{ctx}
				value={was.value}
				kind={field.kind}
				row={was.row}
				{name}
				dense
				link={false}
			/>{/if}
	{/if}
{/snippet}
{#snippet current()}{#if form && field}{@render authored(
			field.kind,
			form.get(name),
			`${id}-${name}`
		)}{/if}{/snippet}

{#if form === undefined}
	<p class="text-xs text-destructive">Field "{name}" is outside a Form.</p>
{:else if redacted}
	<!-- redacted by the query the caller reads: keep the field's slot and span intact so layout never shifts -->
	<FieldControl
		id={`${id}-${name}`}
		label={label ?? fieldLabel(name, redactedMeta?.label ?? field?.kind.label)}
		help={help ?? field_help(name, field?.kind.help)}
		{dense}
		{wide}
		readonly
		dirty={false}
		data-field={name}
		data-field-redacted="true"
	>
		<span
			id={`${id}-${name}`}
			class="text-muted-foreground inline-flex items-center gap-1.5 text-sm select-none"
			data-redacted
			><Glyph name="eyeOff" class="size-3.5 shrink-0 opacity-70" /><span>{t('redacted')}</span
			></span
		>
	</FieldControl>
{:else if field === undefined || !form.readable(name)}
	<!-- not exposed to this caller in this mode (e.g. create-only omission): nothing to edit -->
{:else if field.kind.hidden}
	<!-- hidden: the host fills it -->
{:else if controls.readonly}
	<FieldControl
		id={`${id}-${name}`}
		label={label ?? fieldLabel(name, field.kind.label)}
		help={help ?? field_help(name, field.kind.help)}
		{error}
		{dense}
		{wide}
		readonly
		dirty={false}
		data-field={name}
		{@attach drawn}
	>
		{#if view && was}
			<Changed
				{dense}
				was={was.value === null ? undefined : former}
				now={form.get(name) === null ? undefined : current}
			/>
		{:else if view}{@render current()}
		{:else if field.kind.kind === 'text' && field.kind.format === 'markdown'}
			<div class="min-h-24">
				<Show
					{ctx}
					readonly
					kind={field.kind}
					value={form.get(name)}
					{name}
					row={form.row}
					relation={field.relation}
					{address}
					{was}
				/>
			</div>
		{:else}
			<Show
				{ctx}
				readonly
				dense={dense === true && was !== undefined}
				kind={field.kind}
				value={form.get(name)}
				{name}
				row={form.row}
				relation={field.relation}
				{address}
				{was}
			/>
		{/if}
		{@render beside()}
		{#if form.mode !== 'view' && form.spec.readonly !== true}
			<!-- a value the person's policies never let them change reads as one; only a reason that may pass is said -->
			{#each [...new Set([...form
						.restrictions(name)
						.filter((reason) => reason !== 'no_grant'), ...(field.reason === undefined ? [] : [field.reason])])] as reason (reason)}<p
					class="text-meta"
					data-field-restriction={reason}
				>
					{t(reason)}
				</p>{/each}
		{/if}
	</FieldControl>
{:else}
	{@const disabled = controls.disabled}
	<FieldControl
		id={`${id}-${name}`}
		label={label ?? fieldLabel(name, field.kind.label)}
		help={help ?? field_help(name, field.kind.help)}
		{error}
		{dense}
		{wide}
		required={mandatory}
		dirty={form.field_dirty(name)}
		auto_track={derivedControl}
		was={was === undefined || was.value === null ? undefined : former}
		data-field={name}
		{@attach drawn}
	>
		{#if editor}
			{@render editor({
				value: form.get(name),
				kind: field.kind,
				name,
				id: `${id}-${name}`,
				disabled,
				error,
				on_change: (v) => form.set(name, v),
				form
			})}
		{:else}
			<Editor
				{ctx}
				kind={field.kind}
				value={form.get(name)}
				on_change={(v) => form.set(name, v)}
				{name}
				id={`${id}-${name}`}
				labelledby={`${id}-${name}-label`}
				{disabled}
				{errors}
				row={form.row}
				relation={field.relation}
				{address}
				on_address={address === undefined ? undefined : (a) => form.set(address, a)}
			/>
		{/if}
		{@render beside()}
	</FieldControl>
{/if}
