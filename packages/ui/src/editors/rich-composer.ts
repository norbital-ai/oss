import type { ComposerChip } from './command-menu.js';

/** Result of serializing a `RichComposer` editable surface back to plain text and its live chips. */
export type SerializedComposer = {
	readonly text: string;
	readonly chips: readonly ComposerChip[];
	readonly hasVisual: boolean;
};

/** Whether a DOM node is an atomic `RichComposer` inline chip element. */
export const isComposerChip = (node: Node | null): node is HTMLElement =>
	node instanceof HTMLElement && node.dataset['composerChip'] !== undefined;

/** Builds an atomic `contenteditable="false"` inline badge element with a removable `×` button. */
export function buildChipElement(chip: ComposerChip, removeLabel: string): HTMLSpanElement {
	const el = document.createElement('span');
	el.contentEditable = 'false';
	el.dataset['composerChip'] = chip.kind;
	el.dataset['chipLabel'] = chip.label;
	el.dataset['chipText'] = chip.text;
	if (chip.id !== undefined) el.dataset['chipId'] = chip.id;
	if (chip.sublabel !== undefined) el.dataset['chipSublabel'] = chip.sublabel;

	if (chip.kind === 'ticket') {
		el.className =
			'inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 align-baseline font-mono text-xs font-medium text-foreground select-none';
		const primary = document.createElement('span');
		primary.textContent = chip.label;
		el.append(primary);
		if (chip.sublabel !== undefined && chip.sublabel !== '') {
			const secondary = document.createElement('span');
			secondary.className = 'max-w-36 truncate font-sans font-normal text-muted-foreground';
			secondary.textContent = chip.sublabel;
			el.append(secondary);
		}
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.tabIndex = -1;
		btn.dataset['chipRemove'] = 'true';
		btn.setAttribute('aria-label', `${removeLabel} ${chip.label}`);
		btn.className =
			'hit-expand ml-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-sm font-sans text-muted-foreground transition-colors hover:bg-accent hover:text-foreground';
		btn.textContent = '×';
		el.append(btn);
	} else {
		el.className =
			'inline-flex items-center gap-0.5 rounded bg-info/15 px-1 py-0.5 align-baseline text-sm font-medium text-info select-none';
		const primary = document.createElement('span');
		primary.textContent = chip.label;
		el.append(primary);
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.tabIndex = -1;
		btn.dataset['chipRemove'] = 'true';
		btn.setAttribute('aria-label', `${removeLabel} ${chip.label}`);
		btn.className =
			'hit-expand ml-0.5 inline-flex size-4 cursor-pointer items-center justify-center rounded-sm text-info/70 transition-colors hover:bg-info/20 hover:text-info';
		btn.textContent = '×';
		el.append(btn);
	}
	return el;
}

/** Reads a `ComposerChip` descriptor back out of a chip DOM element. */
function readChip(el: HTMLElement): ComposerChip {
	const rawKind = el.dataset['composerChip'];
	const kind: ComposerChip['kind'] =
		rawKind === 'ticket' ? 'ticket' : rawKind === 'ref' ? 'ref' : 'mention';
	const id = el.dataset['chipId'];
	const sublabel = el.dataset['chipSublabel'];
	return {
		...(id !== undefined ? { id } : {}),
		kind,
		label: el.dataset['chipLabel'] ?? '',
		...(sublabel !== undefined ? { sublabel } : {}),
		text: el.dataset['chipText'] ?? ''
	};
}

/**
 * Whether `node` is a browser-inserted trailing sentinel line break at the very end of a block:
 * in `white-space: pre-wrap`, Chromium appends a placeholder `<br>` or lone `Text("\n")` after a line break
 * so the caret can render on the blank line, and replaces it as soon as the user types.
 */
function isTrailingSentinelBreak(node: Node): boolean {
	if (node.nextSibling !== null) return false;
	const isLoneBreak =
		(node instanceof HTMLElement && node.tagName === 'BR') ||
		(node instanceof Text && node.data === '\n');
	if (!isLoneBreak) return false;
	const prev = node.previousSibling;
	if (prev instanceof HTMLElement && prev.tagName === 'BR') return true;
	if (prev instanceof Text && prev.data.endsWith('\n')) return true;
	return false;
}

/** Serializes a `RichComposer` editable surface into plain text and live inline chips. */
export function serializeComposer(root: HTMLElement): SerializedComposer {
	const chips: ComposerChip[] = [];
	const walk = (node: Node, firstInParent: boolean): string => {
		if (isTrailingSentinelBreak(node)) return '';
		if (node.nodeType === Node.TEXT_NODE) {
			return (node.textContent ?? '').replaceAll('\u00A0', ' ');
		}
		if (!(node instanceof HTMLElement)) return '';
		if (node.dataset['composerChip'] !== undefined) {
			const chip = readChip(node);
			chips.push(chip);
			return chip.text;
		}
		if (node.tagName === 'BR') return '\n';
		const isBlock = node !== root && (node.tagName === 'DIV' || node.tagName === 'P');
		const onlyBr =
			isBlock &&
			node.childNodes.length === 1 &&
			node.firstChild instanceof HTMLElement &&
			node.firstChild.tagName === 'BR';
		let out = '';
		if (!onlyBr) {
			let idx = 0;
			for (const child of node.childNodes) {
				out += walk(child, idx === 0);
				idx += 1;
			}
		}
		return isBlock && !firstInParent ? `\n${out}` : out;
	};

	let raw = '';
	let idx = 0;
	for (const child of root.childNodes) {
		raw += walk(child, idx === 0);
		idx += 1;
	}
	// A lone trailing <br> a browser leaves in an empty contenteditable never counts as content.
	if (chips.length === 0 && raw === '\n') {
		const onlyEmptyBreak =
			root.childNodes.length === 1 &&
			root.firstChild instanceof HTMLElement &&
			(root.firstChild.tagName === 'BR' ||
				((root.firstChild.tagName === 'DIV' || root.firstChild.tagName === 'P') &&
					root.firstChild.childNodes.length === 1 &&
					root.firstChild.firstChild instanceof HTMLElement &&
					root.firstChild.firstChild.tagName === 'BR'));
		if (onlyEmptyBreak) raw = '';
	}
	return {
		text: raw,
		chips,
		hasVisual: chips.length > 0 || raw.length > 0
	};
}

/**
 * Parses Markdown workspace mention links (`[@Label](href)`) back into inline `ref` chips and text runs,
 * so saved drafts and ArrowUp/Down history recall stay WYSIWYG in `RichComposer`.
 */
export function parseMarkdownMentions(text: string): readonly (string | ComposerChip)[] {
	const pattern = /\[@((?:\\[\[\]\\]|[^\]])+)\]\(([^)\s]+)\)/g;
	const segments: (string | ComposerChip)[] = [];
	let cursor = 0;
	for (const match of text.matchAll(pattern)) {
		const raw = match[0];
		const rawLabel = match[1] ?? '';
		const href = match[2] ?? '';
		if (/^(?:https?:|mailto:)/i.test(href)) continue;
		const start = match.index ?? 0;
		if (start > cursor) segments.push(text.slice(cursor, start));
		const label = `@${rawLabel.replace(/\\([\\[\]])/g, '$1')}`;
		segments.push({ kind: 'ref', label, text: raw });
		cursor = start + raw.length;
	}
	if (cursor < text.length) segments.push(text.slice(cursor));
	return segments;
}
