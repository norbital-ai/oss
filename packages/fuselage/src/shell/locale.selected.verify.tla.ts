// Direct-import formal verification of Fuselage shell `locale.kernel.ts`: the language a person is answered in.
// Proves that a choice counts only as a language the workspace declares, by its exact tag and then by its language, that
// a saved one counts before the page's, and that no choice is none, whatever the workspace speaks.
import { selectedLanguage } from './locale.kernel.ts';

type Person = {
	/** The saved choice, then the page's language. */
	readonly choices: readonly (string | null | undefined)[];
	readonly declared: readonly string[];
	readonly selected: string | undefined;
};
const PEOPLE = {
	'no page and nothing saved': {
		choices: [null, null],
		declared: ['en', 'zh'],
		selected: undefined
	},
	'nothing at all': { choices: [], declared: ['en', 'zh'], selected: undefined },
	'a blank choice': { choices: [' ', undefined], declared: ['en', 'zh'], selected: undefined },
	'a saved choice': { choices: ['zh', null], declared: ['en', 'zh'], selected: 'zh' },
	'a saved choice before the page’s': {
		choices: ['en', 'zh'],
		declared: ['en', 'zh'],
		selected: 'en'
	},
	'the page’s where none is saved': {
		choices: [null, 'zh'],
		declared: ['en', 'zh'],
		selected: 'zh'
	},
	'the page’s where the saved one is no longer declared': {
		choices: ['ja', 'zh'],
		declared: ['en', 'zh'],
		selected: 'zh'
	},
	'a page in a language that is not declared': {
		choices: [null, 'ja'],
		declared: ['en', 'zh'],
		selected: undefined
	},
	'an exact tag before its language': {
		choices: ['zh-TW'],
		declared: ['zh', 'zh-TW'],
		selected: 'zh-TW'
	},
	'a language when its tag is not declared': {
		choices: [null, 'zh-SG'],
		declared: ['en', 'zh'],
		selected: 'zh'
	},
	'a tag as the workspace spells it': {
		choices: ['PT_br'],
		declared: ['en', 'pt-BR'],
		selected: 'pt-BR'
	}
} satisfies Readonly<Record<string, Person>>;

let person: keyof typeof PEOPLE = 'nothing at all';

export function visit(next: keyof typeof PEOPLE) {
	person = next;
}

export function everyChoiceIsADeclaredLanguageOrNone() {
	const { choices, declared, selected }: Person = PEOPLE[person];
	return selectedLanguage(choices, declared) === selected;
}
