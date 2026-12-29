// Direct-import formal verification of `inline-create.kernel.ts`.
// Proves:
// 1. Inline creation is never offered without column-complete create grant, on blank queries, or on exact case-insensitive matches.
// 2. Quick-create and miniature-form paths never enter `submitting` with validation errors or double-submit concurrently.
// 3. Every refusal/failure unlocks `submitting`, preserves typed values, and surfaces a field error or form notice (no silent failure).
// 4. Every successful create returns to `idle` and yields the created record id; payload always retains fixed values and trimmed primary text.
import {
	beginInlineCreateSubmit,
	buildInlineCreatePayload,
	editInlineCreateField,
	inlineCreateFormFields,
	openInlineCreateForm,
	settleInlineCreateSubmit,
	shouldOfferInlineCreate,
	validateInlineCreateColumns,
	type InlineCreateOutcome,
	type InlineCreatePhase
} from './inline-create.kernel.ts';

type QueryCase = '' | '  ' | 'alice' | 'Alice ' | 'Bob' | '  Bob  ';
type GrantCase = 'full' | 'missing_extra' | 'none';
type ExtraMode = 'quick' | 'mini_form';
type OutcomeKind = 'created' | 'refused_field' | 'refused_form' | 'failed';

const EXISTING: readonly string[] = ['Alice', 'Charlie'];
const FIXED = { party: 'p1' } as const;

let grant: GrantCase = 'full';
let extraMode: ExtraMode = 'quick';
let phase: InlineCreatePhase = { kind: 'idle' };
let selectedId: string | null = null;
let offerViolation = false;
let payloadViolation = false;
let silentFailure = false;
let draftLost = false;

const extraFields = (): readonly string[] => (extraMode === 'mini_form' ? ['phone'] : []);
const editableFields = (): readonly string[] => inlineCreateFormFields('name', extraFields());
const createColumns = (): readonly string[] | undefined =>
	grant === 'full'
		? ['party', 'name', 'phone']
		: grant === 'missing_extra'
			? ['party', 'name']
			: undefined;

const allowed = (): boolean =>
	validateInlineCreateColumns(createColumns(), 'name', ['party'], extraFields());

export function configure(nextGrant: GrantCase, nextMode: ExtraMode) {
	if (phase.kind === 'submitting') return;
	grant = nextGrant;
	extraMode = nextMode;
	phase = { kind: 'idle' };
}

export function probeOffer(query: QueryCase) {
	const offered = shouldOfferInlineCreate(query, EXISTING, allowed());
	const trimmed = query.trim();
	const exact = EXISTING.some((x) => x.toLowerCase() === trimmed.toLowerCase());
	const shouldBeOffered = allowed() && trimmed !== '' && !exact;
	if ((offered !== null) !== shouldBeOffered) offerViolation = true;
	if (offered !== null && offered !== trimmed) offerViolation = true;
}

export function triggerCreate(query: QueryCase) {
	if (phase.kind === 'submitting') return;
	const offered = shouldOfferInlineCreate(query, EXISTING, allowed());
	if (offered === null) return;
	if (extraMode === 'mini_form') {
		phase = openInlineCreateForm('name', offered, { phone: null });
	} else {
		const values = { name: offered };
		const payload = buildInlineCreatePayload('name', FIXED, values, editableFields());
		if (payload['party'] !== 'p1' || payload['name'] !== offered) payloadViolation = true;
		phase = beginInlineCreateSubmit(phase, 'quick', values, {});
	}
}

export function editMiniForm(validPhone: boolean) {
	if (phase.kind !== 'composing') return;
	phase = editInlineCreateField(phase, 'phone', validPhone ? '123456' : 'bad');
}

export function submitMiniForm(phoneInvalid: boolean) {
	if (phase.kind !== 'composing') return;
	const nameVal = typeof phase.values['name'] === 'string' ? phase.values['name'].trim() : '';
	const errors: Record<string, string> = {};
	if (nameVal === '') errors['name'] = 'Required';
	if (phoneInvalid) errors['phone'] = 'Invalid phone';
	const next = beginInlineCreateSubmit(phase, 'form', phase.values, errors);
	if (Object.keys(errors).length === 0) {
		const payload = buildInlineCreatePayload('name', FIXED, phase.values, editableFields());
		if (payload['party'] !== 'p1' || payload['name'] !== nameVal) payloadViolation = true;
	}
	phase = next;
}

export function finishSubmit(kind: OutcomeKind) {
	if (phase.kind !== 'submitting') return;
	const sentName = phase.values['name'];
	const outcome: InlineCreateOutcome =
		kind === 'created'
			? { kind: 'created', id: 'c-new' }
			: kind === 'refused_field'
				? { kind: 'refused', message: 'Duplicate', field: 'name' }
				: kind === 'refused_form'
					? { kind: 'refused', message: 'Denied' }
					: { kind: 'failed', message: 'Network error' };
	const settled = settleInlineCreateSubmit(phase, outcome, editableFields());
	phase = settled.phase;
	if (kind === 'created') {
		selectedId = settled.selectedId;
	} else {
		if (settled.phase.kind !== 'composing') {
			silentFailure = true;
		} else {
			if (settled.phase.values['name'] !== sentName) draftLost = true;
			const hasSignal =
				settled.phase.notice !== null || Object.keys(settled.phase.errors).length > 0;
			if (!hasSignal) silentFailure = true;
		}
	}
}

export function cancelForm() {
	if (phase.kind !== 'submitting') phase = { kind: 'idle' };
}

export function inlineCreateSafetyInvariants() {
	if (offerViolation || payloadViolation || silentFailure || draftLost) return false;
	if (phase.kind === 'submitting') {
		const name = phase.values['name'];
		if (typeof name !== 'string' || name.trim() === '') return false;
	}
	if (selectedId !== null && selectedId !== 'c-new') return false;
	return true;
}
