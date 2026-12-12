import type { GridCell, GridFocus, InlineEdit } from './grid.svelte.js';

/** Document order across rows. At either end the browser owns Tab so focus can leave the grid. */
export function adjacentCell(cell: GridCell, rows: number, cols: number, reverse: boolean) {
	const index = cell.row * cols + cell.col + (reverse ? -1 : 1);
	if (index < 0 || index >= rows * cols) return null;
	return { row: Math.floor(index / cols), col: index % cols };
}

// Only ordinary single-line editors participate. A picker, multiline field or segmented
// date already has keyboard semantics and must keep its own keys.
const plain = 'input:is(:not([type]),[type=text],[type=email],[type=tel],[type=url],[type=number]):not(:disabled,[readonly],[role],[aria-expanded],[data-inline-editor])';
export function matrixInput(cell: HTMLElement) {
	const input = cell.querySelector<HTMLInputElement>(plain);
	return input?.closest('td') === cell && !input.closest('[data-date-input],[data-period-input],[data-time-range],[data-code-box]') ? input : null;
}

/** Editing a mounted field keeps its native text selection, shortcuts and IME. */
export function matrixEditor() {
	const initial = new WeakMap<HTMLInputElement, string>();
	function enter(input: HTMLInputElement) {
		initial.set(input, input.value);
	}
	function key(event: KeyboardEvent, cell: HTMLTableCellElement) {
		const input = matrixInput(cell);
		if (!input) return false;
		if (event.target === cell) {
			if (event.key === 'F2' || event.key === 'Enter') {
				event.preventDefault();
				input.focus();
				input.select();
				return true;
			}
			// Let the browser insert the character, respecting maxlength, locale and input listeners.
			if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
				input.focus();
				input.select();
				return true;
			}
			return false;
		}
		if (event.target !== input) return false;
		if (event.key === 'Escape') {
			event.preventDefault();
			event.stopPropagation();
			const before = initial.get(input);
			if (before !== undefined && before !== input.value) {
				input.value = before;
				input.dispatchEvent(new Event('input', { bubbles: true }));
			}
			cell.focus();
			return true;
		}
		if (event.altKey || event.ctrlKey || event.metaKey) return true;
		if (event.key === 'Tab') {
			// Within a row, move straight to a neighbouring editor. At a row boundary
			// retain access to actions, links and other controls in native tab order.
			const next = event.shiftKey ? cell.previousElementSibling : cell.nextElementSibling;
			const peer = next instanceof HTMLTableCellElement ? matrixInput(next) : null;
			if (peer) {
				event.preventDefault();
				peer.focus();
				peer.select();
			}
			return true;
		}
		const enter = event.key === 'Enter';
		if (!enter && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return true;
		event.preventDefault();
		const row = cell.parentElement;
		const next = event.key === 'ArrowUp' || (enter && event.shiftKey)
			? row?.previousElementSibling : row?.nextElementSibling;
		const dest = next instanceof HTMLTableRowElement ? next.cells[cell.cellIndex] : undefined;
		if (dest?.hasAttribute('data-column-cell')) {
			const peer = matrixInput(dest);
			if (peer) {
				peer.focus();
				peer.select();
			} else dest.focus();
		} else if (enter) cell.focus();
		return true;
	}
	return { enter, key };
}

/** A staged editor gives the focus back to its grid exactly once, after the commit. */
export function editKey(event: KeyboardEvent, cell: GridCell, rows: number, cols: number, edit: InlineEdit, focus: GridFocus) {
	if (event.isComposing || event.defaultPrevented) return;
	if (event.key === 'Escape') {
		event.preventDefault();
		event.stopPropagation();
		edit.cancel('escape-key');
		focus.focus(cell);
		return;
	}
	if (event.key !== 'Tab' && event.key !== 'Enter') return;
	const tab = event.key === 'Tab';
	const next = tab
		? adjacentCell(cell, rows, cols, event.shiftKey)
		: { row: cell.row + (event.shiftKey ? -1 : 1), col: cell.col };
	if (!next) return; // At the boundary, native Tab exits and blur commits.
	event.preventDefault();
	if (edit.commit(tab ? 'tab-key' : 'enter-key')) focus.focus(next);
}
