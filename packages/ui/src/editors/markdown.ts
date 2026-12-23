import { UI_TEXT, type UiTextKey } from '../i18n.js';
import { lazy } from '../utilities/lazy.svelte.js';
import type { CommandItem } from './command-menu.js';

const parser = lazy(() => import('./markdown-parser.js'));

/** Markdown to HTML with `ReadonlyMarkdown`'s settings, one string a top-level block: raw HTML shown as text, links only to
 * http(s), mailto or relative, images only same-origin (a remote image becomes a link). `breaks` keeps each typed newline a
 * line break. `undefined` until the Markdown parser has loaded (with the first text asked for). */
export const markdown_blocks = (text: string, breaks = false): readonly string[] | undefined =>
	parser()?.markdown_blocks(text, breaks);

/** The default `/` blocks of `MarkdownEditor`, each the Markdown that starts it (typed at a line's start). */
export function markdownBlocks(
	t: (key: UiTextKey) => string = (key) => UI_TEXT[key]
): readonly CommandItem[] {
	const col = t('markdownColumn');
	return [
		{
			id: 'h1',
			label: t('heading1'),
			icon: 'lucide:heading-1',
			insert: '# ',
			group: t('markdownGroupText')
		},
		{
			id: 'h2',
			label: t('heading2'),
			icon: 'lucide:heading-2',
			insert: '## ',
			group: t('markdownGroupText')
		},
		{
			id: 'h3',
			label: t('heading3'),
			icon: 'lucide:heading-3',
			insert: '### ',
			group: t('markdownGroupText')
		},
		{
			id: 'quote',
			label: t('quote'),
			icon: 'lucide:quote',
			insert: '> ',
			group: t('markdownGroupText')
		},
		{
			id: 'bullets',
			label: t('bulletList'),
			icon: 'lucide:list',
			insert: '- ',
			group: t('markdownGroupLists')
		},
		{
			id: 'numbers',
			label: t('numberedList'),
			icon: 'lucide:list-ordered',
			insert: '1. ',
			group: t('markdownGroupLists')
		},
		{
			id: 'checklist',
			label: t('markdownChecklist'),
			icon: 'lucide:list-checks',
			insert: '- [ ] ',
			group: t('markdownGroupLists')
		},
		{
			id: 'table',
			label: t('markdownTable'),
			icon: 'lucide:table',
			insert: `| ${col} | ${col} |\n| --- | --- |\n|  |  |\n`,
			group: t('markdownGroupBlocks')
		},
		{
			id: 'code',
			label: t('codeBlock'),
			icon: 'lucide:code',
			insert: '```\n\n```\n',
			group: t('markdownGroupBlocks')
		},
		{
			id: 'divider',
			label: t('divider'),
			icon: 'lucide:minus',
			insert: '---\n',
			group: t('markdownGroupBlocks')
		}
	];
}
