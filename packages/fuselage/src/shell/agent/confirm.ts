// A held call as its card puts it to the person: the permission it asks for, and the notes it would keep or drop.
import { Option, Schema } from 'effect';
import { MemoryScope } from '../../protocol/shell-schemas.ts';
import { handle_words, humanise } from '../i18n.ts';
import { callableWords } from './steps.ts';

/** An administrator's settings change on its card (`settings:<op>`), by its Settings page operation. */
const SETTINGS_WORDS: { readonly [op: string]: string } = {
	inviteMany: 'Invite members',
	revokeInvitation: 'Revoke an invitation',
	resendInvitation: 'Resend an invitation',
	setSignup: 'Open or close sign-up',
	set_agent: 'Change Assistant settings',
	set_retention: 'Change data retention',
	set_access: 'Change access settings'
};

const Note = { scope: MemoryScope, title: Schema.String };
const heldMemory = Schema.decodeUnknownOption(
	Schema.Union([
		Schema.Struct({ save: Schema.Array(Schema.Struct({ ...Note, text: Schema.String })) }),
		Schema.Struct({ forget: Schema.Array(Schema.Struct(Note)) })
	])
);
/** The notes a held `memory` call would save (with their text) or remove, as its card shows them. */
export const memoryNotes = (
	input: unknown
): readonly { readonly scope: MemoryScope; readonly title: string; readonly text?: string }[] =>
	Option.match(heldMemory(input), {
		onNone: () => [],
		onSome: (held) => ('save' in held ? held.save : held.forget)
	});

/** Human-readable permission scope label for confirmation tooltips (e.g. `act:activities.create` → `Create activities`). */
export function scopeWords(
	scope: string | undefined,
	t: (key: string) => string = (key) => key
): string {
	if (scope === undefined || scope.trim() === '') return '';
	if (scope === 'http:send') return t('Send HTTP requests');
	if (scope === 'tool:memory') return t('Change memory');
	const from = scope.indexOf(':') + 1,
		kind = scope.slice(0, from),
		name = scope.slice(from),
		words = handle_words(name);
	switch (kind) {
		case 'act:':
			return name
				.split(',')
				.map((item) => item.trim())
				.filter((item) => item !== '')
				.map((item) => callableWords(item, t))
				.join(', ');
		case 'run:':
			return t('Run {name}').replace('{name}', words);
		case 'decide:':
			return t('{decision} approval').replace('{decision}', t(humanise(name)));
		case 'settings:':
			return t(SETTINGS_WORDS[name] ?? 'Change {name}').replace('{name}', words);
		case 'mcp:':
			return t('{name} tools').replace('{name}', humanise(name));
		case 'tool:':
			return words;
		// an administrator's task asks for the same scopes, for its one call
		case 'task:':
			return scopeWords(name, t);
		default:
			return handle_words(scope);
	}
}
