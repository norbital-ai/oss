// Pure zero-dep kernel for Combobox / Picker call-site inline creation (`picker.svelte` & `inline-create.verify.tla.ts`).
// Models eligibility (create grant + column coverage + exact-match suppression), miniature form state transitions,
// payload construction, and outcome settlement without any Svelte or host dependencies.

import type { Value } from '@norbital-ai/store/kind';

export type InlineCreateValue = Value;

/** Explicit lifecycle of inline record creation inside a Picker popover. */
export type InlineCreatePhase =
	| { readonly kind: 'idle' }
	| {
			readonly kind: 'composing';
			readonly values: Readonly<Record<string, InlineCreateValue>>;
			readonly errors: Readonly<Record<string, string>>;
			readonly notice: string | null;
	  }
	| {
			readonly kind: 'submitting';
			readonly mode: 'quick' | 'form';
			readonly values: Readonly<Record<string, InlineCreateValue>>;
	  };

export type InlineCreateOutcome =
	| { readonly kind: 'created'; readonly id: string }
	| { readonly kind: 'refused'; readonly message: string; readonly field?: string | undefined }
	| { readonly kind: 'failed'; readonly message: string };

/**
 * Returns the trimmed query when inline creation should be offered as the trailing `+` option, or `null` when
 * creation is disallowed, the query is blank, or an existing option already matches it case-insensitively.
 */
export function shouldOfferInlineCreate(
	query: string,
	optionLabels: readonly string[],
	allowed: boolean
): string | null {
	if (!allowed) return null;
	const trimmed = query.trim();
	if (trimmed === '') return null;
	const needle = trimmed.toLowerCase();
	if (optionLabels.some((label) => label.trim().toLowerCase() === needle)) return null;
	return trimmed;
}

/**
 * Runtime parity check against the viewer's exposed create columns: every configured field (`field`, `values` keys,
 * and miniature-form `fields`) must be admitted by `target.create.columns`.
 */
export function validateInlineCreateColumns(
	createColumns: readonly string[] | undefined,
	field: string,
	fixedKeys: readonly string[],
	extraFields: readonly string[]
): boolean {
	if (createColumns === undefined || createColumns.length === 0) return false;
	const admitted = new Set(createColumns);
	if (!admitted.has(field)) return false;
	for (const key of fixedKeys) if (!admitted.has(key)) return false;
	for (const extra of extraFields) if (!admitted.has(extra)) return false;
	return true;
}

/** Ordered unique list of editable miniature-form fields (the search-bound `field` first, then configured `fields`). */
export function inlineCreateFormFields(
	field: string,
	extraFields: readonly string[] | undefined
): readonly string[] {
	if (extraFields === undefined || extraFields.length === 0) return [field];
	const out: string[] = [field];
	for (const name of extraFields) {
		if (!out.includes(name)) out.push(name);
	}
	return out;
}

/** Builds the create act row: fixed call-site values + editable values, omitting null/blank optional fields so defaults apply. */
export function buildInlineCreatePayload(
	field: string,
	fixedValues: Readonly<Record<string, InlineCreateValue>>,
	draftValues: Readonly<Record<string, InlineCreateValue>>,
	editableFields: readonly string[]
): Record<string, InlineCreateValue> {
	const out: Record<string, InlineCreateValue> = {};
	for (const [k, v] of Object.entries(fixedValues)) {
		if (v !== null) out[k] = v;
	}
	for (const name of editableFields) {
		const raw = draftValues[name];
		if (raw === undefined || raw === null) continue;
		if (typeof raw === 'string') {
			const trimmed = raw.trim();
			if (trimmed === '') continue;
			out[name] = trimmed;
		} else {
			out[name] = raw;
		}
	}
	const primary = draftValues[field];
	if (typeof primary === 'string' && primary.trim() !== '') {
		out[field] = primary.trim();
	}
	return out;
}

/** Opens the miniature inline form prefilled with the typed search query in `field`. */
export function openInlineCreateForm(
	field: string,
	initialText: string,
	defaults: Readonly<Record<string, InlineCreateValue>> = {}
): Extract<InlineCreatePhase, { kind: 'composing' }> {
	return {
		kind: 'composing',
		values: { ...defaults, [field]: initialText.trim() },
		errors: {},
		notice: null
	};
}

/** Updates one field inside the miniature inline form, clearing that field's prior error and any form notice. */
export function editInlineCreateField(
	phase: InlineCreatePhase,
	name: string,
	value: InlineCreateValue
): InlineCreatePhase {
	if (phase.kind !== 'composing') return phase;
	const { [name]: _cleared, ...restErrors } = phase.errors;
	return {
		kind: 'composing',
		values: { ...phase.values, [name]: value },
		errors: restErrors,
		notice: null
	};
}

/** Transitions into `submitting` when not already busy and validation passes; returns errors in `composing` when invalid. */
export function beginInlineCreateSubmit(
	phase: InlineCreatePhase,
	mode: 'quick' | 'form',
	values: Readonly<Record<string, InlineCreateValue>>,
	validationErrors: Readonly<Record<string, string>>
): InlineCreatePhase {
	if (phase.kind === 'submitting') return phase;
	if (Object.keys(validationErrors).length > 0) {
		return {
			kind: 'composing',
			values,
			errors: validationErrors,
			notice: null
		};
	}
	return { kind: 'submitting', mode, values };
}

/** Settles a finished inline creation act, unlocking `submitting` and preserving typed inputs on refusal/failure. */
export function settleInlineCreateSubmit(
	phase: InlineCreatePhase,
	outcome: InlineCreateOutcome,
	editableFields: readonly string[]
): { readonly phase: InlineCreatePhase; readonly selectedId: string | null } {
	if (phase.kind !== 'submitting') return { phase, selectedId: null };
	if (outcome.kind === 'created') {
		return { phase: { kind: 'idle' }, selectedId: outcome.id };
	}
	if (outcome.kind === 'refused') {
		const field =
			outcome.field !== undefined && editableFields.includes(outcome.field)
				? outcome.field
				: undefined;
		return {
			phase: {
				kind: 'composing',
				values: phase.values,
				errors: field === undefined ? {} : { [field]: outcome.message },
				notice: field === undefined ? outcome.message : null
			},
			selectedId: null
		};
	}
	return {
		phase: {
			kind: 'composing',
			values: phase.values,
			errors: {},
			notice: outcome.message
		},
		selectedId: null
	};
}
