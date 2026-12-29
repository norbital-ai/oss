// Direct-import formal verification of Fuselage shell `locale.kernel.ts`.
// Proves explicit stored preference precedence, exact-tag before primary-subtag browser matching,
// workspace available-language scoping (no half-translated locales), and workspace-default fallback.
import { resolveViewerLocale } from './locale.kernel.ts';

type StoredKind = 'none' | 'blank' | 'en' | 'zh';
type BrowserKind = 'empty' | 'zh_cn' | 'zh_tw' | 'en_gb' | 'fr_then_zh' | 'fr_only';
type PoolKind = 'en_only' | 'en_zh' | 'en_zh_zhtw';

let lastResolved: 'none' | 'en' | 'zh' | 'zh-TW' = 'none';
let explicitOverridden = false;
let unsupportedSelected = false;
let autoDetectMissed = false;

const storedOf = (kind: StoredKind): string | null => {
	if (kind === 'none') return null;
	if (kind === 'blank') return '   ';
	return kind;
};

const browserOf = (kind: BrowserKind): readonly string[] => {
	if (kind === 'empty') return [];
	if (kind === 'zh_cn') return ['zh-CN', 'en-US'];
	if (kind === 'zh_tw') return ['zh-TW', 'zh-CN'];
	if (kind === 'en_gb') return ['en-GB', 'zh-CN'];
	if (kind === 'fr_then_zh') return ['fr-FR', 'zh_SG'];
	return ['fr-FR', 'de-DE'];
};

const poolOf = (kind: PoolKind): readonly string[] => {
	if (kind === 'en_only') return ['en'];
	if (kind === 'en_zh') return ['en', 'zh'];
	return ['en', 'zh', 'zh-TW'];
};

export const evaluateViewerLocale = (stored: StoredKind, browser: BrowserKind, pool: PoolKind) => {
	const available = poolOf(pool);
	const out = resolveViewerLocale(storedOf(stored), browserOf(browser), 'en', available);
	if (out === 'en' || out === 'zh' || out === 'zh-TW') {
		lastResolved = out;
	} else {
		unsupportedSelected = true;
	}

	if (stored === 'en' && out !== 'en') explicitOverridden = true;
	if (stored === 'zh' && out !== 'zh') explicitOverridden = true;

	if (stored === 'none' || stored === 'blank') {
		if (!available.includes(out)) unsupportedSelected = true;
		if (pool === 'en_only' && out !== 'en') unsupportedSelected = true;
		if (pool === 'en_zh') {
			if (
				(browser === 'zh_cn' || browser === 'zh_tw' || browser === 'fr_then_zh') &&
				out !== 'zh'
			) {
				autoDetectMissed = true;
			}
			if ((browser === 'empty' || browser === 'en_gb' || browser === 'fr_only') && out !== 'en') {
				autoDetectMissed = true;
			}
		}
		if (pool === 'en_zh_zhtw' && browser === 'zh_tw' && out !== 'zh-TW') {
			autoDetectMissed = true;
		}
	}
};

export const InvariantExplicitPreferenceWins = () => !explicitOverridden;
export const InvariantWorkspaceLanguageScoped = () =>
	!unsupportedSelected &&
	(lastResolved === 'none' ||
		lastResolved === 'en' ||
		lastResolved === 'zh' ||
		lastResolved === 'zh-TW');
export const InvariantClientAutoDetect = () => !autoDetectMissed;
