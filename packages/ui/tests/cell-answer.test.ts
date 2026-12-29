import { phoneWidth } from './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '../src/effect/index.ts';
import { browser } from './view-fixture.ts';
import { mount, flushSync, tick, unmount } from 'svelte';
import Harness from './cell-answer-harness.svelte';

const shown = async (read: (target: HTMLElement) => void) => {
	const close = mount_edge(ManagedRuntime.make(Layer.empty));
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, { target });
	try {
		flushSync();
		await tick();
		read(target);
	} finally {
		await unmount(app);
		target.remove();
		close();
		localStorage.clear();
	}
};
const cells = (target: HTMLElement, within: string) => [
	...target.querySelectorAll<HTMLElement>(`${within} [data-cell-drawn]`)
];
/** Nothing drawn: the browser then puts the placeholder in its place. */
const placeholder = (cell: HTMLElement | undefined) =>
	cell?.textContent === '' &&
	cell.childElementCount === 0 &&
	cell.className.includes("empty:before:content-['—']");

it.live('a table cell that draws nothing shows a dash, and a badge there is a filled tag', () =>
	browser(() =>
		shown((target) => {
			const [first, second] = cells(target, 'tbody');
			assert.match(first?.querySelector('span')?.className ?? '', /\bbg-destructive\b/);
			assert.equal(placeholder(first), false);
			assert.equal(placeholder(second), true);
		})
	)
);

it.live(
	"a phone card's fields read as one line: a badge among them is underlined text in its colour",
	() =>
		browser(async () => {
			phoneWidth();
			await shown((target) => {
				const [first, second] = cells(target, '[data-row-card]');
				const badge = first?.querySelector('span')?.className ?? '';
				assert.match(badge, /\bunderline\b/);
				assert.match(badge, /tone-destructive-text/);
				assert.doesNotMatch(badge, /\bbg-destructive\b/);
				assert.equal(placeholder(second), true);
			});
		})
);
