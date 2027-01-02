// What a page's failures say to the person reading them. The page client words each one where it makes it, so a page
// prints `.error.message` as it is. The English sentence is the catalogue key; `shell/i18n-zh.ts` holds the Chinese.
import type { Unavailable } from '@norbital-ai/host-api';
import type { ActConflict, ActRefused, ProtocolFailed, ReadFailed } from '../decl/errors.ts';
import type { ActUnknown } from '../decl/errors/act.ts';
import { CONNECTION_LOST, FAULT, type TransportFailed } from '../decl/errors/browser.ts';
import { message_text, type MessageValues } from '../decl/errors/refusal.ts';
import { RATE_LIMITED } from '../protocol/wire.ts';
import type { FuselageConfig } from './fuselage.ts';

type PageFailure =
	| ActRefused
	| ActConflict
	| ActUnknown
	| ProtocolFailed
	| ReadFailed
	| TransportFailed
	| Unavailable;

const CONFLICT = 'Someone else changed this in the meantime. Reload and try again.';
const UNKNOWN = 'We could not confirm that this went through. Check before you try again.';
/** The server failed part-way: what a call's body had already written stays written. */
export const UNFINISHED =
	'Something went wrong on our side before this finished. Part of it may be saved: check before you try again.';
/** The write stands; only its answer is unreadable. */
export const SAVED_UNREAD =
	'This was saved, but the page could not show the result. Reload to see it.';
const WAITING = 'This record is waiting for approval and cannot be changed until that is decided.';
const WAITING_ON =
	'This record is waiting for approval and cannot be changed until that is decided. {approvers} can request changes.';
const SENT_BACK = 'Changes were requested on this record. Only {who} can make them.';
const ACCEPTS = 'This file is not accepted here: {accept}, up to {max}.';
const UPDATED = 'This workspace was updated. Reload to continue with the new version.';
const INVALID = 'Something here is not valid. Check what you entered or attached, and try again.';
const TOO_MUCH = 'This is too much at once. Try a smaller part.';
/** What each code means to a person and what they can do; a code not here is a fault of ours (`FAULT`). */
const WORDS: Readonly<Record<string, string>> = {
	approval_split: 'These changes need separate approvals. Save them one at a time.',
	busy: 'This workspace is busy. Please try again shortly.',
	check: INVALID,
	closed: UPDATED,
	conflict: CONFLICT,
	expired: 'This took too long to send. Try again.',
	forbidden: 'You do not have permission to do this. Ask an administrator if you need it.',
	invalid_input: INVALID,
	locked: 'This record is locked and cannot be changed.',
	missing_ref: 'A record chosen here no longer exists. Choose another and try again.',
	not_found: 'This no longer exists, or you do not have access to it. Reload to see the latest.',
	overflow: TOO_MUCH,
	overlap: 'This period overlaps another record. Change it and try again.',
	rate_limited: RATE_LIMITED,
	refused: 'This cannot be done as it stands. Ask an administrator for help.',
	release_changed: UPDATED,
	required: 'Something needed is missing. Fill it in and try again.',
	restricted: 'Other records still use this one. Change or remove those first.',
	source_changed: 'What this was prepared from has changed. Reload and start again.',
	too_large: TOO_MUCH,
	transport: CONNECTION_LOST,
	unauthenticated: 'You are signed out. Sign in and try again.',
	unavailable: 'This is not available right now. Wait a moment and try again.',
	unique: 'Another record already has this value. Change it and try again.'
};
const INVALID_FIELD = 'What you entered for {field} is not valid. Change it and try again.';
/** The same, naming the fields a refusal names. */
const FIELD_WORDS: Readonly<Record<string, string>> = {
	check: INVALID_FIELD,
	invalid_input: INVALID_FIELD,
	required: '{field} is missing. Fill it in and try again.',
	unique: 'Another record already has this {field}. Change it and try again.'
};
/** Codes whose message can be a sentence for whoever typed the value: a custom field's `validate`, a member's details. */
const SENTENCES: ReadonlySet<string> = new Set([
	'check',
	'invalid_input',
	'rate_limited',
	'refused'
]);
/** Written for the source's author instead: it opens mid-sentence or with a path, or names a field, a rule or an id. */
const FOR_AUTHORS = /^[a-z]|^\d+\.|(^|\W)['"`]|[A-Za-z][._][A-Za-z]|[\da-f]{8}-/;

/** The sentence a code and the platform's message come to. */
export const failure_words = (code: string, message: string): string =>
	SENTENCES.has(code) && !FOR_AUTHORS.test(message) ? message : (WORDS[code] ?? FAULT);
/** A type a file input takes, in a word: `application/pdf` is PDF, `image/*` image, `.xlsx` XLSX. */
const type_name = (accepted: string): string =>
	accepted === '*/*'
		? 'any file'
		: accepted.endsWith('/*')
			? accepted.slice(0, -2).replace('application', 'document')
			: accepted
					.replace(/^.*spreadsheetml.*$/, 'xlsx')
					.replace(/^.*wordprocessingml.*$/, 'docx')
					.replace(/^.*\/(x-)?|^\./, '')
					.toUpperCase();

type Reader = Pick<FuselageConfig, 'locale' | 'messages' | 'catalog' | 'on_warning'>;

/** `about`: the catalogue prefixes of what was asked (`models.orders`, `automations.price.input`), whose fields it may name. */
const words_for = (error: PageFailure, reader: Reader, about: readonly string[]): string => {
	const say = (text: string, values?: MessageValues) => message_text(reader.messages, text, values);
	const listed = (items: readonly string[], type: Intl.ListFormatType) =>
		new Intl.ListFormat(reader.locale, { type }).format(new Set(items));
	/** A field as the form captions it: its catalogue entry (a child's too, for a row under its parent), else its name in words. */
	const caption = (field: string, owners: readonly string[]) => {
		const children = Object.entries(reader.catalog ?? {}).flatMap(([model, { relations = {} }]) =>
			Object.values(relations).some(({ targets }) =>
				targets.some((to) => owners.includes(`models.${to}`))
			)
				? [`models.${model}`]
				: []
		);
		const captioned = [...owners, ...children]
			.map((owner) => reader.messages?.[`${owner}.fields.${field}`])
			.find((text) => text !== undefined);
		return (
			captioned ??
			field
				.replace(/_id$/, '')
				.replaceAll('_', ' ')
				.replace(/^\w/, (first) => first.toUpperCase())
		);
	};
	switch (error._tag) {
		case 'ActConflict':
			return say(CONFLICT);
		case 'ActUnknown':
			return say(UNKNOWN);
		case 'Unavailable':
			return say(failure_words('unavailable', error.message));
		// worded where they are made
		case 'ProtocolFailed':
		case 'TransportFailed':
			return say(error.message);
		case 'ActRefused': {
			// an authored refusal keeps its own words; one whose key no catalogue holds is worded by its code
			if (error.key !== undefined && error.message !== error.key) return error.message;
			const { approvers, who, accept, max, model, fields } =
				(error.key === undefined && error.values) || {};
			if (approvers !== undefined)
				return say(WAITING_ON, {
					approvers: listed(String(approvers).split('\n'), 'disjunction')
				});
			if (who !== undefined)
				return say(SENT_BACK, { who: listed(String(who).split('\n'), 'disjunction') });
			if (error.data !== undefined) return say(WAITING);
			if (accept !== undefined) {
				const types = String(accept).split(','),
					extensions = types.filter((type) => type.startsWith('.'));
				return say(ACCEPTS, {
					accept: listed(
						(extensions.length > 0 ? extensions : types).map((type) => say(type_name(type))),
						'disjunction'
					),
					max: String(max).replace(/^(\d+)([KMG])i?B$/, '$1 $2B')
				});
			}
			const words = failure_words(error.code, error.message),
				named = words === error.message ? undefined : FIELD_WORDS[error.code],
				names =
					fields === undefined
						? error.field === undefined
							? []
							: [error.field]
						: String(fields).split(',');
			if (named === undefined || names.length === 0) return say(words);
			const owners = model === undefined ? about : [`models.${model}`];
			return say(named, {
				field: listed(
					names.map((name) => caption(name, owners)),
					'conjunction'
				)
			});
		}
		case 'ReadFailed':
			return say(failure_words(error.code, error.message));
	}
};

/**
 * Gives a failure its reader's words, in the viewer's language: what happened and what to do next, naming no id, code
 * or source. What it said before stays on its fields and, outside production, in the console (`on_warning`).
 */
export const in_words = <E extends PageFailure>(
	error: E,
	reader: Reader,
	{ words, about = [] }: { readonly words?: string; readonly about?: readonly string[] } = {}
): E => {
	const message =
		words === undefined ? words_for(error, reader, about) : message_text(reader.messages, words);
	if (message !== error.message) reader.on_warning?.(`${error._tag}: ${error.message}`);
	return Object.assign(error, { message });
};
