// Direct-import formal verification of `inline-create.kernel.ts`: what each step of creating a record from a picker
// answers, case by case. The tables are written from the rules: who may create and with which columns, which words are
// offered, which fields the form shows, what is sent, and where the form goes on each answer. What must be allowed
// stands beside what must be refused, so a picker that never creates fails here. Every field of each answer is read.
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
	type InlineCreatePhase,
	type InlineCreateValue
} from './inline-create.kernel.ts';

type Rule = 'offer' | 'columns' | 'fields' | 'payload' | 'open' | 'edit' | 'submit' | 'settle';
type Names = readonly string[];
type Values = Readonly<Record<string, InlineCreateValue>>;
type Errors = Readonly<Record<string, string>>;

/** What is typed, the options listed, whether the viewer may create, and the words offered (`null`: none). */
const OFFERS: readonly (readonly [
	typed: string,
	listed: Names,
	allowed: boolean,
	offered: string | null
])[] = [
	['Bob', [], true, 'Bob'],
	['Bob', ['Alice', 'Charlie'], true, 'Bob'],
	['  Bob  ', ['Alice'], true, 'Bob'],
	['Bob Lee', ['Bob', 'Lee'], true, 'Bob Lee'],
	// part of an option, or more than one, is not that option
	['Ali', ['Alice'], true, 'Ali'],
	['Alice B', ['Alice'], true, 'Alice B'],
	['Alice', ['Alice'], true, null],
	['alice', ['ALICE'], true, null],
	[' ALICE ', ['Charlie', 'alice'], true, null],
	['Alice', [' alice '], true, null],
	['', [], true, null],
	['   ', [], true, null],
	// an option without words is no match for anything
	['Bob', [''], true, 'Bob'],
	['Bob', [], false, null],
	['Bob', ['Alice'], false, null]
];

/** The columns the viewer may fill in, the search field, the fixed keys, the form's own fields, and whether to create. */
const COLUMNS: readonly (readonly [
	columns: Names | undefined,
	field: string,
	fixed: Names,
	extras: Names,
	creates: boolean
])[] = [
	[['name'], 'name', [], [], true],
	[['party', 'name', 'phone'], 'name', ['party'], ['phone'], true],
	[['phone', 'name', 'party', 'memo'], 'name', ['party'], ['phone'], true],
	[['party', 'site', 'name'], 'name', ['party', 'site'], [], true],
	[['name', 'phone', 'memo'], 'name', [], ['phone', 'memo'], true],
	[undefined, 'name', [], [], false],
	[[], 'name', [], [], false],
	// one column missing is enough, wherever it stands
	[['party', 'phone'], 'name', ['party'], ['phone'], false],
	[['name', 'phone'], 'name', ['party'], ['phone'], false],
	[['party', 'name'], 'name', ['party'], ['phone'], false],
	[['party', 'name'], 'name', ['party', 'site'], [], false],
	[['site', 'name'], 'name', ['party', 'site'], [], false],
	[['name', 'phone'], 'name', [], ['phone', 'memo'], false],
	[['name', 'memo'], 'name', [], ['phone', 'memo'], false]
];

/** The search field, the configured ones, and the fields of the form: the search field first, each once. */
const FIELDS: readonly (readonly [field: string, extras: Names | undefined, shown: Names])[] = [
	['name', undefined, ['name']],
	['name', [], ['name']],
	['name', ['phone'], ['name', 'phone']],
	['name', ['phone', 'email'], ['name', 'phone', 'email']],
	['name', ['phone', 'name', 'email'], ['name', 'phone', 'email']],
	['name', ['name'], ['name']],
	['name', ['phone', 'email', 'phone'], ['name', 'phone', 'email']]
];

/** The fixed values, what the form holds, the fields it shows, and the row sent; `name` is the search field. */
const PAYLOADS: readonly (readonly [fixed: Values, draft: Values, shown: Names, row: Values])[] = [
	[{}, { name: 'Bob' }, ['name'], { name: 'Bob' }],
	[{ party: 'p1' }, { name: '  Bob ' }, ['name'], { party: 'p1', name: 'Bob' }],
	[
		{ party: 'p1' },
		{ name: 'Bob', phone: ' 123 ' },
		['name', 'phone'],
		{ party: 'p1', name: 'Bob', phone: '123' }
	],
	// nothing typed is not sent, so the field's default applies
	[{}, { name: 'Bob', phone: '' }, ['name', 'phone'], { name: 'Bob' }],
	[{}, { name: 'Bob', phone: '   ' }, ['name', 'phone'], { name: 'Bob' }],
	[{}, { name: 'Bob', phone: null }, ['name', 'phone'], { name: 'Bob' }],
	[{}, { name: 'Bob' }, ['name', 'phone'], { name: 'Bob' }],
	[{ party: null, site: 's1' }, { name: 'Bob' }, ['name'], { site: 's1', name: 'Bob' }],
	// zero, no and an empty list are answers, not blanks
	[
		{ rank: 0, active: false },
		{ name: 'Bob', age: 0, vip: false, tags: [] },
		['name', 'age', 'vip', 'tags'],
		{ rank: 0, active: false, name: 'Bob', age: 0, vip: false, tags: [] }
	],
	[
		{},
		{ name: 'Bob', address: { city: 'Ipoh' } },
		['name', 'address'],
		{ name: 'Bob', address: { city: 'Ipoh' } }
	],
	// a value of a field the form does not show stays here, save for the search field's own
	[{}, { name: 'Bob', secret: 'x' }, ['name'], { name: 'Bob' }],
	[{}, { name: ' Bob ', phone: '1' }, ['phone'], { phone: '1', name: 'Bob' }],
	// what is typed wins over the fixed value of the same field, and a blank leaves it
	[{ phone: '1' }, { name: 'Bob', phone: '2' }, ['name', 'phone'], { phone: '2', name: 'Bob' }],
	[{ phone: '1' }, { name: 'Bob', phone: ' ' }, ['name', 'phone'], { phone: '1', name: 'Bob' }],
	[{ name: 'Fixed' }, { name: 'Bob' }, ['name'], { name: 'Bob' }],
	[{ name: 'Fixed' }, { name: '  ' }, ['name'], { name: 'Fixed' }],
	// no words in the search field, and none are sent
	[{}, { name: '' }, ['name'], {}],
	[{}, { name: '  ' }, ['name'], {}],
	[{}, { name: ' ' }, [], {}],
	[{}, { name: null }, ['name'], {}],
	[{}, {}, ['name'], {}],
	[{}, { name: 7 }, ['name'], { name: 7 }]
];

const IDLE: InlineCreatePhase = { kind: 'idle' };
const composing = (
	values: Values,
	errors: Errors = {},
	notice: string | null = null
): InlineCreatePhase => ({ kind: 'composing', values, errors, notice });
const submitting = (mode: 'quick' | 'form', values: Values): InlineCreatePhase => ({
	kind: 'submitting',
	mode,
	values
});

/** What is typed when the form opens, the other fields' defaults, and what the form then holds. */
const OPENED: readonly (readonly [typed: string, defaults: Values | undefined, held: Values])[] = [
	['Bob', undefined, { name: 'Bob' }],
	['  Bob ', {}, { name: 'Bob' }],
	['Bob', { phone: null, rank: 1 }, { phone: null, rank: 1, name: 'Bob' }],
	['Bob', { name: 'default' }, { name: 'Bob' }]
];

/** The form, the field typed into and its value, and the form after: that field's error and the notice are gone. */
const EDITS: readonly (readonly [
	form: InlineCreatePhase,
	field: string,
	value: InlineCreateValue,
	after: InlineCreatePhase
])[] = [
	[composing({ name: 'Bob' }), 'phone', '1', composing({ name: 'Bob', phone: '1' })],
	[composing({ name: 'Bob', phone: '1' }), 'phone', null, composing({ name: 'Bob', phone: null })],
	[
		composing({ name: 'Bob', phone: 'x' }, { name: 'Taken', phone: 'Invalid' }, 'Denied'),
		'phone',
		'1',
		composing({ name: 'Bob', phone: '1' }, { name: 'Taken' })
	],
	[
		composing({ name: 'Bob' }, { name: 'Taken' }),
		'phone',
		'1',
		composing({ name: 'Bob', phone: '1' }, { name: 'Taken' })
	],
	// nothing is typed into a form that is not open, or already sent
	[IDLE, 'name', 'Bob', IDLE],
	[submitting('form', { name: 'Bob' }), 'name', 'Eve', submitting('form', { name: 'Bob' })]
];

/** The form, how it is sent and with what, what is wrong with it, and the form after. */
const SUBMITS: readonly (readonly [
	form: InlineCreatePhase,
	mode: 'quick' | 'form',
	values: Values,
	wrong: Errors,
	after: InlineCreatePhase
])[] = [
	[IDLE, 'quick', { name: 'Bob' }, {}, submitting('quick', { name: 'Bob' })],
	[composing({ name: 'Bo' }), 'form', { name: 'Bob' }, {}, submitting('form', { name: 'Bob' })],
	[
		composing({ name: 'Bob' }, { name: 'Taken' }, 'Denied'),
		'form',
		{ name: 'Bob' },
		{},
		submitting('form', { name: 'Bob' })
	],
	// one thing wrong keeps the form, with what was typed and what is wrong now
	[
		IDLE,
		'quick',
		{ name: 'Bob' },
		{ name: 'Too short' },
		composing({ name: 'Bob' }, { name: 'Too short' })
	],
	[
		composing({ name: '' }, { name: 'Required' }, 'Denied'),
		'form',
		{ name: 'Bob', phone: 'x' },
		{ phone: 'Invalid' },
		composing({ name: 'Bob', phone: 'x' }, { phone: 'Invalid' })
	],
	[
		composing({ name: '', phone: 'x' }),
		'form',
		{ name: '', phone: 'x' },
		{ name: 'Required', phone: 'Invalid' },
		composing({ name: '', phone: 'x' }, { name: 'Required', phone: 'Invalid' })
	],
	// a second press while the first is on its way changes nothing, right or wrong
	[
		submitting('quick', { name: 'Bob' }),
		'form',
		{ name: 'Eve' },
		{},
		submitting('quick', { name: 'Bob' })
	],
	[
		submitting('form', { name: 'Bob' }),
		'form',
		{ name: '' },
		{ name: 'Required' },
		submitting('form', { name: 'Bob' })
	]
];

const SENT = { name: 'Bob', phone: '1' };
/** The form, the answer that came back, and the form after with the record then selected; it shows `name` and `phone`. */
const SETTLED: readonly (readonly [
	form: InlineCreatePhase,
	answer: InlineCreateOutcome,
	after: InlineCreatePhase,
	selected: string | null
])[] = [
	[submitting('form', SENT), { kind: 'created', id: 'c1' }, IDLE, 'c1'],
	[submitting('quick', SENT), { kind: 'created', id: 'c2' }, IDLE, 'c2'],
	// a refusal about a field the form shows stands at that field, and any other above the form
	[
		submitting('form', SENT),
		{ kind: 'refused', message: 'Taken', field: 'name' },
		composing(SENT, { name: 'Taken' }),
		null
	],
	[
		submitting('quick', SENT),
		{ kind: 'refused', message: 'Invalid', field: 'phone' },
		composing(SENT, { phone: 'Invalid' }),
		null
	],
	[
		submitting('form', SENT),
		{ kind: 'refused', message: 'Closed', field: 'party' },
		composing(SENT, {}, 'Closed'),
		null
	],
	[
		submitting('form', SENT),
		{ kind: 'refused', message: 'Denied' },
		composing(SENT, {}, 'Denied'),
		null
	],
	[
		submitting('form', SENT),
		{ kind: 'failed', message: 'Offline' },
		composing(SENT, {}, 'Offline'),
		null
	],
	// an answer nobody waits for any more selects nothing and leaves the form alone
	[IDLE, { kind: 'created', id: 'c1' }, IDLE, null],
	[
		composing({ name: 'Eve' }, { name: 'Taken' }),
		{ kind: 'created', id: 'c1' },
		composing({ name: 'Eve' }, { name: 'Taken' }),
		null
	],
	[
		composing({ name: 'Eve' }),
		{ kind: 'failed', message: 'Offline' },
		composing({ name: 'Eve' }),
		null
	]
];

let rule: Rule = 'offer';

export function look(next: Rule) {
	rule = next;
}

/** A value as text, its keys in one order; a key that holds nothing at all shows. */
const textOf = (value: unknown): string =>
	Array.isArray(value)
		? `[${value.map(textOf).join()}]`
		: typeof value === 'object' && value !== null
			? `{${Object.entries(value)
					.map(([key, held]) => `${key}:${textOf(held)}`)
					.sort()
					.join()}}`
			: typeof value === 'string'
				? JSON.stringify(value)
				: String(value);
const same = (a: unknown, b: unknown): boolean => textOf(a) === textOf(b);

/** Typed words nobody listed are offered as they will be saved, and only to a viewer who may create. */
export const newWordsAreOffered = () =>
	rule !== 'offer' ||
	OFFERS.every(
		([typed, listed, allowed, offered]) =>
			shouldOfferInlineCreate(typed, listed, allowed) === offered
	);

/** A viewer who may fill in every column needed creates, and one who lacks any of them does not. */
export const everyColumnNeededIsAdmitted = () =>
	rule !== 'columns' ||
	COLUMNS.every(
		([columns, field, fixed, extras, creates]) =>
			validateInlineCreateColumns(columns, field, fixed, extras) === creates
	);

/** The form shows the search field first, then each configured field once. */
export const theFormShowsEachFieldOnce = () =>
	rule !== 'fields' ||
	FIELDS.every(([field, extras, shown]) => same(inlineCreateFormFields(field, extras), shown));

/** What was typed and fixed is sent, trimmed, and a blank is left out. */
export const whatIsTypedIsSent = () =>
	rule !== 'payload' ||
	PAYLOADS.every(([fixed, draft, shown, row]) =>
		same(buildInlineCreatePayload('name', fixed, draft, shown), row)
	);

/** The form opens clean, with the typed words in the search field and the defaults in the others. */
export const theFormOpensWithTheTypedWords = () =>
	rule !== 'open' ||
	OPENED.every(([typed, defaults, held]) =>
		same(openInlineCreateForm('name', typed, defaults), composing(held))
	);

/** Typing into a field keeps the rest and clears that field's error and the notice. */
export const typingClearsItsOwnError = () =>
	rule !== 'edit' ||
	EDITS.every(([form, field, value, after]) =>
		same(editInlineCreateField(form, field, value), after)
	);

/** A form with nothing wrong is sent, one with anything wrong is kept and says what, and one on its way stays so. */
export const onlyARightFormIsSentAndOnce = () =>
	rule !== 'submit' ||
	SUBMITS.every(([form, mode, values, wrong, after]) =>
		same(beginInlineCreateSubmit(form, mode, values, wrong), after)
	);

/** A created record is selected; any other answer gives the form back as sent, with the reason in its place. */
export const everyAnswerSettlesTheForm = () =>
	rule !== 'settle' ||
	SETTLED.every(([form, answer, after, selected]) =>
		same(settleInlineCreateSubmit(form, answer, ['name', 'phone']), {
			phase: after,
			selectedId: selected
		})
	);
