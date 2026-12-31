// Pure zero-dependency sheet editing kernel (`grid.svelte.ts`, `table/Table.svelte`, `date-matrix/DateMatrix.svelte`
// and `sheet.verify.tla.ts`): spreadsheet text, where a paste lands, and staged cell edits with undo.

/** A cell by its row and column index. */
export type SheetCell = { readonly row: number; readonly col: number };
/** Text entered into one cell. */
export type SheetEntry = SheetCell & { readonly raw: string };

const quoted = (value: string): string =>
	/[\t\n\r"]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

/** Rows of cells as spreadsheets write tab-separated text: a cell holding a tab, a line break or a quote is quoted. */
export const sheetText = (rows: readonly (readonly string[])[]): string =>
	rows.map((row) => row.map(quoted).join('\t')).join('\n');

/**
 * Tab-separated text as rows of cells, quoted cells read back as they were written. One line break at the end
 * closes the last row instead of opening an empty one, as spreadsheets end what they copy.
 */
export const sheetCells = (text: string): string[][] => {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = '';
	let at = 0;
	let open = false;
	while (at < text.length) {
		const char = text.charAt(at);
		if (open) {
			if (char !== '"') cell += char;
			else if (text.charAt(at + 1) === '"') {
				cell += '"';
				at += 1;
			} else open = false;
		} else if (char === '"' && cell === '') open = true;
		else if (char === '\t') {
			row.push(cell);
			cell = '';
		} else if (char === '\n' || char === '\r') {
			if (char === '\r' && text.charAt(at + 1) === '\n') at += 1;
			row.push(cell);
			rows.push(row);
			row = [];
			cell = '';
			if (at + 1 === text.length) return rows;
		} else cell += char;
		at += 1;
	}
	if (text !== '') rows.push([...row, cell]);
	return rows;
};

/**
 * Where pasted cells land, as spreadsheets fit them: one cell fills the whole selection, a block tiles a
 * selection at least its size, and any other block lands whole from the selection's top left. Nothing lands
 * past the grid. `rows` and `cols` are the area covered.
 */
export const pastePlan = (
	cells: readonly (readonly string[])[],
	origin: SheetCell,
	selected: { readonly rows: number; readonly cols: number },
	grid: { readonly rows: number; readonly cols: number }
): { readonly entries: readonly SheetEntry[]; readonly rows: number; readonly cols: number } => {
	const height = cells.length;
	const width = cells.reduce((most, line) => Math.max(most, line.length), 0);
	if (height === 0 || width === 0) return { entries: [], rows: 0, cols: 0 };
	const tiles =
		(height === 1 && width === 1) ||
		(selected.rows >= height && selected.cols >= width && (selected.rows > 1 || selected.cols > 1));
	const rows = Math.max(0, Math.min(tiles ? selected.rows : height, grid.rows - origin.row));
	const cols = Math.max(0, Math.min(tiles ? selected.cols : width, grid.cols - origin.col));
	const entries: SheetEntry[] = [];
	for (let down = 0; down < rows; down++) {
		const line = cells[down % height];
		if (line === undefined || line.length === 0) continue;
		for (let across = 0; across < cols; across++) {
			const raw = line[across % line.length];
			if (raw !== undefined)
				entries.push({ row: origin.row + down, col: origin.col + across, raw });
		}
	}
	return { entries, rows, cols };
};

/** What this sheet last copied, and whether the system clipboard took it. */
export type Copied = { readonly text: string; readonly osWritten: boolean };

/** The text a paste takes: this sheet's own copy when the system clipboard never got it, else the clipboard's. */
export const pasteText = (copied: Copied | null, clipboard: string): string =>
	copied !== null && !copied.osWritten
		? copied.text
		: clipboard !== ''
			? clipboard
			: (copied?.text ?? '');

/** How many steps of staged edits can be undone. */
export const UNDO_STEPS = 30;

/** Cell edits waiting to be saved, the edits before each step (newest last), and the cells whose entry was refused. */
export type Staged<V> = {
	readonly edits: ReadonlyMap<string, V>;
	readonly undo: readonly ReadonlyMap<string, V>[];
	readonly errors: ReadonlyMap<string, string>;
};

/** What one cell's entry came to. */
export type Verdict<V> =
	/** A value other than the saved one. */
	| { readonly kind: 'set'; readonly key: string; readonly value: V }
	/** The saved value again: the cell is no longer edited. */
	| { readonly kind: 'same'; readonly key: string }
	/** An entry the cell refuses: it keeps what it had and is marked with the reason. */
	| { readonly kind: 'invalid'; readonly key: string; readonly reason: string }
	/** A cell that takes no edit, or not this one. */
	| { readonly kind: 'skip'; readonly reason?: string | undefined };

/** Nothing staged. */
export const noStaged = <V>(): Staged<V> => ({ edits: new Map(), undo: [], errors: new Map() });

/**
 * One step of entries. Accepted ones are staged together and undone together; a refused one marks its cell,
 * and an accepted one clears its mark. A step that stages nothing leaves nothing to undo. A `whole` step is
 * one entry for many cells: if any cell refuses it, none takes it, and the first to refuse is marked.
 */
export const stage = <V>(
	state: Staged<V>,
	verdicts: readonly Verdict<V>[],
	whole = false,
	steps: number = UNDO_STEPS
): {
	readonly state: Staged<V>;
	readonly applied: number;
	readonly invalid: number;
	readonly skipped: number;
	/** The first reason an entry was refused or skipped for. */
	readonly refusal: string | null;
} => {
	const edits = new Map(state.edits);
	const errors = new Map(state.errors);
	let applied = 0;
	let invalid = 0;
	let skipped = 0;
	let refusal: string | null = null;
	for (const verdict of verdicts) {
		if (verdict.kind === 'skip') {
			skipped += 1;
			refusal ??= verdict.reason ?? null;
		} else if (verdict.kind === 'invalid') {
			errors.set(verdict.key, verdict.reason);
			invalid += 1;
			refusal ??= verdict.reason;
		} else {
			errors.delete(verdict.key);
			if (verdict.kind === 'set') edits.set(verdict.key, verdict.value);
			else edits.delete(verdict.key);
			applied += 1;
		}
	}
	const refused = whole ? verdicts.find((verdict) => verdict.kind === 'invalid') : undefined;
	if (refused !== undefined)
		return {
			state: { ...state, errors: new Map(state.errors).set(refused.key, refused.reason) },
			applied: 0,
			invalid,
			skipped,
			refusal
		};
	return {
		state:
			applied === 0
				? { ...state, errors }
				: { edits, undo: steps < 1 ? [] : [...state.undo, state.edits].slice(-steps), errors },
		applied,
		invalid,
		skipped,
		refusal
	};
};

/** The edits as they were before the last step; refused cells keep their marks. */
export const undoStaged = <V>(state: Staged<V>): Staged<V> => {
	const before = state.undo.at(-1);
	return before === undefined
		? state
		: { edits: before, undo: state.undo.slice(0, -1), errors: state.errors };
};

/** After a save: what was saved is no longer staged, unless the cell was edited again meanwhile. */
export const saved = <V>(
	state: Staged<V>,
	entries: readonly { readonly key: string; readonly value: V }[],
	same: (a: V, b: V) => boolean
): Staged<V> => {
	const edits = new Map(state.edits);
	for (const { key, value } of entries) {
		const now = edits.get(key);
		if (now !== undefined && same(now, value)) edits.delete(key);
	}
	return { edits, undo: edits.size === 0 ? [] : state.undo, errors: state.errors };
};
