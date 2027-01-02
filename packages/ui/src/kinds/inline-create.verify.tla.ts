// Direct-import formal verification of `inline-create.kernel.ts`.
// Proves:
// 1. Inline creation is never offered without column-complete create grant, on blank queries, or on exact case-insensitive matches.
// 2. Quick-create and miniature-form paths never enter `submitting` with validation errors or double-submit concurrently.
// 3. Every refusal/failure unlocks `submitting`, preserves typed values, and surfaces a field error or form notice (no silent failure).
// 4. Every successful create returns to `idle` and yields the created record id; payload always retains fixed values and trimmed primary text.
// What each step must answer is written here from the rule, never asked of the kernel; `inline-create.cases.verify.tla.ts`
// holds the case by case tables.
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

/** Who may create: the quick path fills in `party` and `name`, and the form `phone` besides. */
const MAY_CREATE: Readonly<Record<GrantCase, Readonly<Record<ExtraMode, boolean>>>> = {
	full: { quick: true, mini_form: true },
	missing_extra: { quick: true, mini_form: false },
	none: { quick: false, mini_form: false }
};
/** The words offered beside `EXISTING` to a viewer who may create. */
const OFFERED: Readonly<Record<QueryCase, 'Bob' | null>> = {
	'': null,
	'  ': null,
	alice: null,
	'Alice ': null,
	Bob: 'Bob',
	'  Bob  ': 'Bob'
};
/** What a refused or failed create says, and where: at a field of the form, or above it. */
const SAYS: Readonly<
	Record<
		Exclude<OutcomeKind, 'created'>,
		readonly [nameError: string | undefined, notice: string | null]
	>
> = {
	refused_field: ['Duplicate', null],
	refused_form: [undefined, 'Denied'],
	failed: [undefined, 'Network error']
};

let grant: GrantCase = 'full';
let extraMode: ExtraMode = 'quick';
let phase: InlineCreatePhase = { kind: 'idle' };
let selectedId: string | null = null;
let offerViolation = false;
let payloadViolation = false;
let silentFailure = false;
let draftLost = false;
let stepViolation = false;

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

type Values = Extract<InlineCreatePhase, { kind: 'composing' }>['values'];
const sameValues = (a: Values, b: Values): boolean =>
	Object.keys(a).length === Object.keys(b).length &&
	Object.keys(a).every((name) => a[name] === b[name]);

export function configure(nextGrant: GrantCase, nextMode: ExtraMode) {
	if (phase.kind === 'submitting') return;
	grant = nextGrant;
	extraMode = nextMode;
	phase = { kind: 'idle' };
}

export function probeOffer(query: QueryCase) {
	if (allowed() !== MAY_CREATE[grant][extraMode]) offerViolation = true;
	const offered = shouldOfferInlineCreate(query, EXISTING, allowed());
	if (offered !== (MAY_CREATE[grant][extraMode] ? OFFERED[query] : null)) offerViolation = true;
}

export function triggerCreate(query: QueryCase) {
	if (phase.kind === 'submitting') return;
	const offered = shouldOfferInlineCreate(query, EXISTING, allowed());
	if (offered === null) return;
	if (extraMode === 'mini_form') {
		phase = openInlineCreateForm('name', offered, { phone: null });
		if (phase.values['name'] !== 'Bob' || phase.values['phone'] !== null) stepViolation = true;
		if (Object.keys(phase.errors).length !== 0 || phase.notice !== null) stepViolation = true;
	} else {
		const values = { name: offered };
		const payload = buildInlineCreatePayload('name', FIXED, values, editableFields());
		if (payload['party'] !== 'p1' || payload['name'] !== offered) payloadViolation = true;
		phase = beginInlineCreateSubmit(phase, 'quick', values, {});
		if (phase.kind !== 'submitting' || phase.mode !== 'quick') stepViolation = true;
	}
}

export function editMiniForm(validPhone: boolean) {
	if (phase.kind !== 'composing') return;
	const { values, errors } = phase;
	const next = editInlineCreateField(phase, 'phone', validPhone ? '123456' : 'bad');
	if (
		next.kind !== 'composing' ||
		next.values['phone'] !== (validPhone ? '123456' : 'bad') ||
		next.values['name'] !== values['name'] ||
		next.errors['phone'] !== undefined ||
		next.errors['name'] !== errors['name'] ||
		next.notice !== null
	)
		stepViolation = true;
	phase = next;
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
		// the phone is sent once it is typed, and only from a form that shows it
		const phone = extraMode === 'mini_form' ? (phase.values['phone'] ?? undefined) : undefined;
		if (payload['phone'] !== phone) payloadViolation = true;
		if (next.kind !== 'submitting' || next.mode !== 'form') stepViolation = true;
	} else if (
		next.kind !== 'composing' ||
		next.errors['name'] !== errors['name'] ||
		next.errors['phone'] !== errors['phone'] ||
		next.notice !== null
	)
		stepViolation = true;
	if (next.kind !== 'idle' && !sameValues(next.values, phase.values)) stepViolation = true;
	phase = next;
}

/** A second press, with other words, while the first create is on its way. */
export function pressAgain() {
	if (phase.kind !== 'submitting') return;
	const { mode, values } = phase;
	const next = beginInlineCreateSubmit(phase, 'form', { name: 'Eve' }, {});
	if (next.kind !== 'submitting' || next.mode !== mode || !sameValues(next.values, values))
		stepViolation = true;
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
		if (settled.phase.kind !== 'idle' || settled.selectedId !== 'c-new') stepViolation = true;
	} else {
		if (settled.selectedId !== null) stepViolation = true;
		if (settled.phase.kind !== 'composing') {
			silentFailure = true;
		} else {
			if (settled.phase.values['name'] !== sentName) draftLost = true;
			const hasSignal =
				settled.phase.notice !== null || Object.keys(settled.phase.errors).length > 0;
			if (!hasSignal) silentFailure = true;
			const [nameError, notice] = SAYS[kind];
			if (settled.phase.errors['name'] !== nameError || settled.phase.notice !== notice)
				silentFailure = true;
		}
	}
}

export function cancelForm() {
	if (phase.kind !== 'submitting') phase = { kind: 'idle' };
}

export function inlineCreateSafetyInvariants() {
	if (offerViolation || payloadViolation || silentFailure || draftLost || stepViolation)
		return false;
	if (phase.kind === 'submitting') {
		const name = phase.values['name'];
		if (typeof name !== 'string' || name.trim() === '') return false;
	}
	if (selectedId !== null && selectedId !== 'c-new') return false;
	return true;
}
