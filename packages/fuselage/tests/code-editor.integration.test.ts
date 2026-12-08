// @vitest-environment happy-dom
import './setup-happy-dom.js';
import { flushSync, mount, unmount } from 'svelte';
import { writable } from 'svelte/store';
import { beforeEach, expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import Controlled from './fixtures/editor/controlled.svelte';

// happy-dom 21 fires selectionchange synchronously, inside the CodeMirror update that moved the selection; a browser
// queues it as a task, after the update. A spy, so it ends with each test (`restoreMocks`): files share a worker, and a
// patch left on the document re-queued every later file's selectionchange until millions of timers filled the heap.
beforeEach(() => {
	const dispatch = document.dispatchEvent.bind(document);
	vi.spyOn(document, 'dispatchEvent').mockImplementation((event) =>
		event.type === 'selectionchange'
			? (setTimeout(() => dispatch(event), 0), true)
			: dispatch(event)
	);
});

it.each(['Amount expression', '金额表达式'])(
	'controlled CEL text preserves its editing node and focus: %s',
	async (label) => {
		const target = document.body.appendChild(document.createElement('div'));
		const source = writable('net');
		const component = mount(Controlled, { target, props: { source, label } });
		try {
			// CodeMirror loads with the first editor shown
			const editor = await vi.waitFor(() => {
				const found = target.querySelector<HTMLElement>('.cm-content');
				if (found === null) throw new Error('Code editor did not render its editing node');
				return found;
			});
			editor.focus();
			source.set('net * decimal("0.05")');
			flushSync();
			expect(target.querySelector('.cm-content')).toBe(editor);
			expect(document.activeElement).toBe(editor);
			expect(editor.textContent).toBe('net * decimal("0.05")');
			expect(editor.getAttribute('aria-labelledby')).toBe('commission-expression-label');
			source.set('net * decimal("0.10")');
			flushSync();
			expect(target.querySelector('.cm-content')).toBe(editor);
			expect(editor.textContent).toBe('net * decimal("0.10")');
		} finally {
			await unmount(component);
			target.remove();
		}
	}
);
