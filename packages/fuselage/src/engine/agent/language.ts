// The language Norbius uses with a person, in the chat and on a voice call: the one their interface shows them
// (`selectedLanguage`), by the choice saved on their record, else by the page they write from. In chat, where there is
// neither (a sender on a channel who is no member, a group, a linked member who never saved one, a visitor, a task no
// person attends) `writeIn` is omitted and Norbius answers in the language of the message; the engine's fixed replies,
// which know no message, are then in the workspace's own. On a live voice call (`speakIn`), Norbius supports ONLY the
// workspace's declared internationalization languages in their standard spoken forms — never dialects and never other
// languages, even if the underlying voice model could speak them.
import { selectedLanguage } from '../../shell/locale.kernel.ts';

const ENGLISH = new Intl.DisplayNames(['en'], { type: 'language' });
/** `zh` as the model is told it: `Chinese (zh)`. */
export const languageName = (language: string): string =>
	`${ENGLISH.of(language) ?? language} (${language})`;

/** Primary BCP-47 language subtag, lowercased (`zh-SG` -> `zh`). */
export const primaryLanguageTag = (language: string): string =>
	language.trim().toLowerCase().split(/[-_]/)[0] ?? '';

/**
 * Deduplicated non-empty workspace internationalization languages, preserving declaration order.
 * Falls back to `[language]` when no workspace list is supplied, or `['en']` (the engine default).
 */
export const supportedLanguages = (
	languages?: readonly string[],
	language?: string
): readonly string[] => {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const entry of languages ?? []) {
		const trimmed = entry.trim();
		const key = trimmed.toLowerCase();
		if (trimmed === '' || seen.has(key)) continue;
		seen.add(key);
		result.push(trimmed);
	}
	if (result.length > 0) return result;
	const fallback = language?.trim();
	return fallback !== undefined && fallback !== '' ? [fallback] : ['en'];
};

/** What Norbius is called in a language that has its own name for it, spelled so. The system text holds the English one. */
const NAMED: { readonly [language: string]: string } = { zh: 'Norbius - 工作区智能体' };

/** The closing note's line: one person's own, so never in the system text or a tool, which a workspace's people share. */
export const writeIn = (language: string): string => {
	const named = NAMED[primaryLanguageTag(language)];
	return `Write to this person in ${languageName(language)} whatever language they use, unless this request asks for another.${named === undefined ? '' : ` In it your name is exactly "${named}", with the hyphen.`} Names, record values, code and quotes stay as they are.`;
};

/**
 * Live voice language policy: strictly restricted to the workspace's declared internationalization languages in their
 * standard spoken forms — never regional/spoken dialects and never languages outside the workspace list.
 */
export const speakIn = (language: string | undefined, languages?: readonly string[]): string => {
	const supported = supportedLanguages(languages, language);
	const preferred = language === undefined ? undefined : selectedLanguage([language], supported);
	const list = supported.map(languageName).join(', ');
	const single = supported.length === 1;
	const hasChinese = supported.some((code) => primaryLanguageTag(code) === 'zh');
	const hasCantonese = supported.some((code) => primaryLanguageTag(code) === 'yue');
	const dialectExamples = hasCantonese
		? 'Hokkien, Teochew, Hakka, or other local or regional dialects'
		: 'Hokkien, Teochew, Cantonese, Hakka, or other local or regional dialects';
	const standardNote = hasChinese ? ' (for example, Standard Mandarin only for Chinese)' : '';
	const scope = single
		? `This workspace supports ONLY ${list}.`
		: `This workspace supports ONLY its configured internationalization languages: ${list}.`;
	const replyRule = single
		? `Always answer in ${list}.`
		: preferred !== undefined
			? `Understand only these supported workspace languages (${list}), and answer in ${languageName(preferred)} unless the user explicitly asks to switch to another supported workspace language from this list (${list}).`
			: `Understand and answer ONLY in these supported workspace languages (${list}), following whichever of them the user speaks.`;
	const rejectIn = single
		? list
		: preferred !== undefined
			? `the closest supported workspace language (or ${languageName(preferred)} if none is closer)`
			: 'the closest supported workspace language';
	const noun = single ? 'language' : 'languages';
	const choice = single ? 'it' : 'one of them';

	return [
		scope,
		'Never accept, converse in, or switch to any other language, even if you are capable of understanding or speaking it.',
		replyRule,
		`Dialects are NOT supported: only the standard spoken form of each listed language is supported${standardNote}; regional or spoken dialects (such as ${dialectExamples}) are not supported, even if you can partially understand or speak them.`,
		`If the user speaks an unsupported language or dialect, or asks for one, do not pretend to understand or fulfill the request in it — politely decline in ${rejectIn}, explain that dialects or that language are not supported, and name ONLY this workspace’s supported ${noun} (${list}) so they can continue in ${choice}.`,
		`Never claim to support other languages, dialects, or a broader number of languages; if asked which languages you support, list ONLY ${list} and state that dialects are not supported.`,
		'Names, record values and quotes stay as they are.'
	].join(' ');
};
