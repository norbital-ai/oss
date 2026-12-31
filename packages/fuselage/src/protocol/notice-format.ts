// Lightweight structured markup parser shared by inbox emails (`engine/runs/mail.ts`) and the in-app bell (`shell/Bell.svelte`).
// Supports GFM pipe tables, section headings (`##`/`###`), bullet lists (`-`/`–`), inline pill badges (`` `badge` ``),
// bold (`**text**`), and clickable http(s) URLs. Plain-text notices parse into plain paragraphs unchanged.

export type TableAlign = 'left' | 'center' | 'right';

export type NoticeBlock =
	| { readonly kind: 'heading'; readonly text: string }
	| {
			readonly kind: 'table';
			readonly headers: readonly string[];
			readonly alignments: readonly TableAlign[];
			readonly rows: readonly (readonly string[])[];
	  }
	| { readonly kind: 'list'; readonly items: readonly string[] }
	| { readonly kind: 'paragraph'; readonly lines: readonly string[] };

export type NoticeInline =
	| { readonly kind: 'text'; readonly text: string }
	| { readonly kind: 'badge'; readonly text: string }
	| { readonly kind: 'strong'; readonly text: string }
	| { readonly kind: 'link'; readonly text: string; readonly href: string };

const TABLE_SEP_CELL = /^:?-{2,}:?$/;
const HEADING_LINE = /^#{2,3}\s+(.+)$/;
const ANY_HEADING_LINE = /^#{1,6}\s+(.+)$/;
const FENCE_LINE = /^`{3,}|^~{3,}/;
const BULLET_LINE = /^(?:[-–•])\s+(.+)$/;

const splitTableRow = (line: string): readonly string[] | null => {
	const trimmed = line.trim();
	if (!trimmed.includes('|')) return null;
	const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
	const cells = inner.split('|').map((cell) => cell.trim());
	return cells.length >= 2 ? cells : null;
};

const parseTableSeparator = (line: string, expectedCols: number): readonly TableAlign[] | null => {
	const cells = splitTableRow(line);
	if (cells === null || cells.length !== expectedCols) return null;
	const alignments: TableAlign[] = [];
	for (const cell of cells) {
		if (!TABLE_SEP_CELL.test(cell)) return null;
		const left = cell.startsWith(':');
		const right = cell.endsWith(':');
		alignments.push(left && right ? 'center' : right ? 'right' : 'left');
	}
	return alignments;
};

/** Parses notification body text into blocks (headings, pipe tables, bullet lists, paragraphs). */
export function parseNoticeBlocks(text: string): readonly NoticeBlock[] {
	const rawLines = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
	const blocks: NoticeBlock[] = [];
	let i = 0;
	while (i < rawLines.length) {
		const line = rawLines[i] ?? '';
		const trimmed = line.trim();
		if (trimmed === '') {
			i++;
			continue;
		}
		const heading = HEADING_LINE.exec(trimmed);
		if (heading?.[1] !== undefined) {
			blocks.push({ kind: 'heading', text: heading[1].trim() });
			i++;
			continue;
		}
		const headerCells = splitTableRow(line);
		const nextLine = rawLines[i + 1];
		const alignments =
			headerCells !== null && nextLine !== undefined
				? parseTableSeparator(nextLine, headerCells.length)
				: null;
		if (headerCells !== null && alignments !== null) {
			i += 2;
			const rows: (readonly string[])[] = [];
			while (i < rawLines.length) {
				const rowLine = rawLines[i] ?? '';
				if (rowLine.trim() === '') break;
				const cells = splitTableRow(rowLine);
				if (cells === null) break;
				const normalized = Array.from({ length: headerCells.length }, (_, col) => cells[col] ?? '');
				rows.push(normalized);
				i++;
			}
			blocks.push({ kind: 'table', headers: headerCells, alignments, rows });
			continue;
		}
		const bullet = BULLET_LINE.exec(trimmed);
		if (bullet?.[1] !== undefined) {
			const items: string[] = [];
			while (i < rawLines.length) {
				const itemLine = (rawLines[i] ?? '').trim();
				const match = BULLET_LINE.exec(itemLine);
				if (match?.[1] === undefined) break;
				items.push(match[1].trim());
				i++;
			}
			blocks.push({ kind: 'list', items });
			continue;
		}
		const lines: string[] = [];
		while (i < rawLines.length) {
			const current = rawLines[i] ?? '';
			const curTrim = current.trim();
			if (curTrim === '' || HEADING_LINE.test(curTrim) || BULLET_LINE.test(curTrim)) break;
			const maybeHeader = splitTableRow(current);
			const peek = rawLines[i + 1];
			if (
				maybeHeader !== null &&
				peek !== undefined &&
				parseTableSeparator(peek, maybeHeader.length) !== null
			)
				break;
			lines.push(current);
			i++;
		}
		if (lines.length > 0) blocks.push({ kind: 'paragraph', lines });
	}
	// Drop tables that ended up with zero data rows (e.g. empty alert categories) and any heading that owned only that table.
	const compact: NoticeBlock[] = [];
	for (const block of blocks) {
		if (block.kind === 'table' && block.rows.length === 0) {
			if (compact.at(-1)?.kind === 'heading') compact.pop();
			continue;
		}
		compact.push(block);
	}
	return compact;
}

const INLINE_TOKEN = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|(https?:\/\/[^\s<>()]+)/gi;
const TRAILING_PUNCT = /[.,;:!?)'"\]]+$/;

/** Splits one line of notification text into inline text, pill badges, bold text, and clickable URLs. */
export function parseNoticeInline(text: string): readonly NoticeInline[] {
	const out: NoticeInline[] = [];
	const regex = new RegExp(INLINE_TOKEN.source, 'gi');
	let cursor = 0;
	for (const match of text.matchAll(regex)) {
		const start = match.index;
		if (start === undefined) continue;
		const badge = match[1];
		const strong = match[2];
		const rawUrl = match[3];
		if (badge !== undefined) {
			if (start > cursor) out.push({ kind: 'text', text: text.slice(cursor, start) });
			out.push({ kind: 'badge', text: badge });
			cursor = start + match[0].length;
		} else if (strong !== undefined) {
			if (start > cursor) out.push({ kind: 'text', text: text.slice(cursor, start) });
			out.push({ kind: 'strong', text: strong });
			cursor = start + match[0].length;
		} else if (rawUrl !== undefined) {
			const cleaned = rawUrl.replace(TRAILING_PUNCT, '');
			if (cleaned === '') continue;
			if (start > cursor) out.push({ kind: 'text', text: text.slice(cursor, start) });
			out.push({ kind: 'link', text: cleaned, href: cleaned });
			cursor = start + cleaned.length;
		}
	}
	if (cursor < text.length) out.push({ kind: 'text', text: text.slice(cursor) });
	return out;
}

/** Strips inline badge/bold markup for subjects and plain-text outputs. */
export const stripInlineMarkup = (text: string): string =>
	parseNoticeInline(text)
		.map((part) => part.text)
		.join('');

/**
 * Prepares notification Markdown for `ReadonlyMarkdown`: drops empty-row GFM pipe tables (e.g. empty alert digest
 * categories) and any heading that owned only that table, while keeping every other Markdown feature intact.
 */
export function cleanNoticeMarkdown(text: string): string {
	const rawLines = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n');
	const kept: string[] = [];
	let i = 0;
	let inFence = false;
	while (i < rawLines.length) {
		const line = rawLines[i] ?? '';
		const trimmed = line.trim();
		if (FENCE_LINE.test(trimmed)) {
			inFence = !inFence;
			kept.push(line);
			i++;
			continue;
		}
		if (!inFence) {
			const headerCells = splitTableRow(line);
			const nextLine = rawLines[i + 1];
			const alignments =
				headerCells !== null && nextLine !== undefined
					? parseTableSeparator(nextLine, headerCells.length)
					: null;
			if (headerCells !== null && alignments !== null) {
				let rowEnd = i + 2;
				let dataRows = 0;
				while (rowEnd < rawLines.length) {
					const rowLine = rawLines[rowEnd] ?? '';
					if (rowLine.trim() === '') break;
					if (splitTableRow(rowLine) === null) break;
					dataRows++;
					rowEnd++;
				}
				if (dataRows === 0) {
					// Pop blank lines and any immediately preceding heading that owned only this empty table.
					while (kept.length > 0 && (kept.at(-1) ?? '').trim() === '') kept.pop();
					if (kept.length > 0 && ANY_HEADING_LINE.test((kept.at(-1) ?? '').trim())) kept.pop();
					i = rowEnd;
					continue;
				}
				for (let k = i; k < rowEnd; k++) kept.push(rawLines[k] ?? '');
				i = rowEnd;
				continue;
			}
		}
		kept.push(line);
		i++;
	}
	return kept
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
}

/** Converts structured notification text into clean plain text (tables become readable lines, no raw pipes). */
export function noticePlainText(text: string): string {
	const blocks = parseNoticeBlocks(text);
	if (blocks.length === 0) return stripInlineMarkup(text);
	return blocks
		.map((block) => {
			switch (block.kind) {
				case 'heading':
					return stripInlineMarkup(block.text);
				case 'paragraph':
					return block.lines.map(stripInlineMarkup).join('\n');
				case 'list':
					return block.items.map((item) => `- ${stripInlineMarkup(item)}`).join('\n');
				case 'table':
					return block.rows
						.map((row) =>
							row
								.map((cell) => stripInlineMarkup(cell))
								.filter((cell) => cell !== '')
								.join(' · ')
						)
						.join('\n');
			}
		})
		.join('\n\n');
}
