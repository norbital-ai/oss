// Pure zero-dependency viewer locale resolution kernel for the Fuselage workspace shell.
// Formally verified by sibling `locale.verify.tla.ts`.

const normalizeTag = (tag: string): string => {
	const lower = tag.trim().toLowerCase();
	if (lower === '') return '';
	return lower.includes('_') ? lower.split('_').join('-') : lower;
};

const primarySubtag = (normalized: string): string => {
	const dash = normalized.indexOf('-');
	return dash === -1 ? normalized : normalized.slice(0, dash);
};

const matchAvailableLocale = (candidate: string, available: readonly string[]): string | null => {
	const norm = normalizeTag(candidate);
	if (norm === '') return null;
	for (let i = 0; i < available.length; i++) {
		const lang = available[i];
		if (lang !== undefined && normalizeTag(lang) === norm) return lang;
	}
	const primary = primarySubtag(norm);
	if (primary === '') return null;
	for (let i = 0; i < available.length; i++) {
		const lang = available[i];
		if (lang !== undefined && primarySubtag(normalizeTag(lang)) === primary) return lang;
	}
	return null;
};

/**
 * The language a person selected, as the workspace spells it: the first of `choices` it declares, what counts most first
 * (the choice saved on their record, then the language their page shows). None where there is none.
 */
export const selectedLanguage = (
	choices: readonly (string | null | undefined)[],
	declared: readonly string[]
): string | undefined => {
	for (let i = 0; i < choices.length; i++) {
		const language = matchAvailableLocale(choices[i] ?? '', declared);
		if (language !== null) return language;
	}
	return undefined;
};

/**
 * Resolve the viewer's initial workspace locale:
 * 1. Explicit stored preference (`fuselage.locale`) when set;
 * 2. First browser language (`navigator.languages`) matching an available workspace language;
 * 3. Workspace default locale.
 */
export const resolveViewerLocale = (
	stored: string | null | undefined,
	browserLanguages: readonly string[],
	workspaceLocale: string,
	availableLanguages: readonly string[]
): string => {
	if (stored !== null && stored !== undefined) {
		const trimmed = stored.trim();
		if (trimmed !== '') return trimmed;
	}
	const pool = availableLanguages.length > 0 ? availableLanguages : [workspaceLocale];
	for (let i = 0; i < browserLanguages.length; i++) {
		const candidate = browserLanguages[i];
		if (candidate === undefined) continue;
		const matched = matchAvailableLocale(candidate, pool);
		if (matched !== null) return matched;
	}
	return workspaceLocale;
};
