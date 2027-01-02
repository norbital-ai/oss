// Direct-import formal verification of Fuselage shell `locale.kernel.ts`: the language each viewer gets, by name.
// Proves the answer for a stored choice, for browser tags by their exact form and then by their language, in the
// browser's order, and for a workspace whose one language is not spelled as its locale.
import { resolveViewerLocale } from './locale.kernel.ts';

type Viewer = {
	readonly stored?: string | null;
	readonly browser: readonly string[];
	readonly locale: string;
	readonly languages: readonly string[];
	readonly gets: string;
};
const VIEWERS = {
	'a stored choice wins over the browser': {
		stored: 'zh',
		browser: ['en-US'],
		locale: 'en',
		languages: ['en', 'zh'],
		gets: 'zh'
	},
	'a stored choice is read without its blanks': {
		stored: ' zh ',
		browser: ['en-US'],
		locale: 'en',
		languages: ['en', 'zh'],
		gets: 'zh'
	},
	'a blank choice is none': {
		stored: ' ',
		browser: ['zh-CN'],
		locale: 'en',
		languages: ['en', 'zh'],
		gets: 'zh'
	},
	'no choice yet': {
		stored: null,
		browser: ['zh-CN'],
		locale: 'en',
		languages: ['en', 'zh'],
		gets: 'zh'
	},
	'one language that is not the locale': {
		browser: ['en-US'],
		locale: 'en-SG',
		languages: ['en'],
		gets: 'en'
	},
	'no languages declared': { browser: ['zh-CN', 'en-GB'], locale: 'en', languages: [], gets: 'en' },
	'no browser language is spoken': {
		browser: ['fr-FR', 'de'],
		locale: 'zh',
		languages: ['en', 'zh'],
		gets: 'zh'
	},
	'a browser that says nothing': { browser: [], locale: 'zh', languages: ['en', 'zh'], gets: 'zh' },
	'an exact tag before its language': {
		browser: ['zh-TW'],
		locale: 'en',
		languages: ['en', 'zh', 'zh-TW'],
		gets: 'zh-TW'
	},
	'a language when its tag is not there': {
		browser: ['zh-HK'],
		locale: 'en',
		languages: ['en', 'zh', 'zh-TW'],
		gets: 'zh'
	},
	'the browser’s first language, not the workspace’s': {
		browser: ['zh-CN', 'en-US'],
		locale: 'en',
		languages: ['en', 'zh'],
		gets: 'zh'
	},
	'a later browser language when the first is not spoken': {
		browser: ['fr-FR', 'zh-CN', 'en-US'],
		locale: 'en',
		languages: ['en', 'zh'],
		gets: 'zh'
	},
	'a tag with an underscore and capitals, as the workspace spells it': {
		browser: ['ZH_tw'],
		locale: 'en',
		languages: ['en', 'zh', 'zh-TW'],
		gets: 'zh-TW'
	},
	'a language that only begins alike': {
		browser: ['enm'],
		locale: 'zh',
		languages: ['en', 'zh'],
		gets: 'zh'
	}
} satisfies Readonly<Record<string, Viewer>>;

let viewer: keyof typeof VIEWERS = 'no choice yet';

export function visit(next: keyof typeof VIEWERS) {
	viewer = next;
}

export function everyViewerGetsTheirLanguage() {
	const { stored, browser, locale, languages, gets }: Viewer = VIEWERS[viewer];
	return resolveViewerLocale(stored, browser, locale, languages) === gets;
}
