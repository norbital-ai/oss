/// <reference types="@vitest/browser-playwright" />
import { expect, test } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import Primitives from '../../ui/tests/hostile-primitives-harness.svelte';
import '../../ui/src/base.css';
import { HOSTILE, misrendered } from './support/hostile.ts';

const WIDTHS = [160, 320, 640];
/** The places that size a part to its narrowest: a min-content track, an auto table column, an unshrunk flex item. */
const NARROWEST = ['min-content', 'table', 'flex-row'];
const box = (element: Element) => element.getBoundingClientRect();
const round = (n: number) => Math.round(n);

/** Faults `misrendered` cannot name: a mark off its one line, a control squeezed away, a label under its value. */
function sharper(part: HTMLElement, root: HTMLElement): string[] {
	const frame = box(root);
	const faults: string[] = [];
	const clippedAbove = (element: HTMLElement) => {
		for (let up = element.parentElement; up !== null && up !== root; up = up.parentElement)
			if (getComputedStyle(up).overflowX !== 'visible') return true;
		return false;
	};
	// the part itself stays in its root (`misrendered` measures what is inside it against it)
	if (box(part).right > frame.right + 1 && !clippedAbove(part))
		faults.push(`wide part: ends ${round(box(part).right - frame.right)}px past its root`);
	// a badge, a button and a relation chip are one line, and never wider than their place
	for (const mark of part.querySelectorAll<HTMLElement>(
		'button:not([data-slot=accordion-trigger]):not([role=tab]), [data-button], [data-state-value], [data-enum-value], [data-ref] > *'
	)) {
		if (
			getComputedStyle(mark).visibility === 'hidden' ||
			mark.closest('[aria-hidden=true]') !== null
		)
			continue;
		const { width, height, right } = box(mark);
		if (width === 0 && height === 0) continue;
		if (height > 44)
			faults.push(`tall mark: ${mark.tagName.toLowerCase()} is ${round(width)}x${round(height)}`);
		if (right > frame.right + 1 && !clippedAbove(mark))
			faults.push(
				`wide mark: ${mark.tagName.toLowerCase()} ends ${round(right - frame.right)}px past its root`
			);
	}
	// text stays inside its root too: a long word drawn past a box that kept its own width
	const range = document.createRange();
	for (const element of [part, ...part.querySelectorAll<HTMLElement>('*')])
		for (const node of element.childNodes) {
			if (node.nodeType !== Node.TEXT_NODE || (node.textContent ?? '').trim() === '') continue;
			range.selectNode(node);
			const drawn = range.getBoundingClientRect();
			if (drawn.width === 0 || (drawn.right <= frame.right + 1 && drawn.left >= frame.left - 1))
				continue;
			const style = getComputedStyle(element);
			if (style.visibility !== 'hidden' && style.overflowX === 'visible' && !clippedAbove(element))
				faults.push(
					`spill: ${element.tagName.toLowerCase()} "${(node.textContent ?? '').trim().slice(0, 12)}" drawn ${round(drawn.left - frame.left)}..${round(drawn.right - frame.left)} of ${round(frame.width)}`
				);
		}
	// an editor keeps a width a finger and a few characters fit in (no field is laid out under 10rem: `Columns`, `Section`)
	for (const holder of part.matches('[data-control]')
		? [part]
		: part.querySelectorAll<HTMLElement>('[data-control]'))
		for (const control of box(holder).width < 160
			? []
			: holder.querySelectorAll<HTMLElement>('input, textarea, [role=combobox]')) {
			const { width, height } = box(control);
			if (width < 48 || height < 24)
				faults.push(
					`squeezed control: ${control.tagName.toLowerCase()} is ${round(width)}x${round(height)}`
				);
		}
	// a field's label sits above its value, never across it
	for (const label of part.querySelectorAll<HTMLElement>('[id$="-label"]:not(.sr-only)')) {
		const field = label.closest('[data-field], [role=group], div.grid');
		const value = field?.querySelector<HTMLElement>('[data-readonly], input, [role=combobox]');
		if (value == null) continue;
		const a = box(label),
			b = box(value);
		if (
			a.bottom > b.top + 1 &&
			b.bottom > a.top + 1 &&
			a.right > b.left + 1 &&
			b.right > a.left + 1
		)
			faults.push(`overlap: label "${label.textContent?.trim().slice(0, 12)}" over its value`);
	}
	return faults;
}

for (const [index, value] of HOSTILE.entries())
	test(`primitives, fields and values hold a hostile value in place (${index}: ${JSON.stringify(value.slice(0, 24))})`, async () => {
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		localStorage.clear();
		const view = mount(Primitives, { target, props: { value, widths: WIDTHS } });
		try {
			// read-only inputs and custom renderers arrive by import; overflow probes and tab strips measure after layout
			for (let i = 0; i < 6; i++) {
				flushSync();
				await tick();
				await new Promise((resolve) => requestAnimationFrame(resolve));
			}
			// script that breaks between any two characters is a character wide at its narrowest, whatever draws it
			const probe = document.createElement('span');
			probe.style.cssText = 'display:inline-block;width:min-content;font-size:14px';
			probe.textContent = value;
			target.append(probe);
			const breaksAnywhere = value.trim().length >= 4 && box(probe).width < 28;
			probe.remove();
			const faults: string[] = [];
			for (const root of target.querySelectorAll<HTMLElement>('[data-root]')) {
				for (const place of root.querySelectorAll<HTMLElement>('[data-in]'))
					for (const part of place.querySelectorAll<HTMLElement>('[data-part]'))
						for (const fault of [...misrendered(part), ...sharper(part, root)].filter(
							(line) =>
								!(
									breaksAnywhere &&
									line.startsWith('column') &&
									NARROWEST.includes(place.dataset['in'] ?? '')
								)
						))
							faults.push(
								`${root.dataset['root']}px ${place.dataset['in']} ${part.dataset['part']}: ${fault}`
							);
			}
			expect(faults).toEqual([]);
		} finally {
			await unmount(view);
			target.remove();
			document.body.replaceChildren();
			localStorage.clear();
		}
	});

for (const value of [HOSTILE[2], HOSTILE[3], HOSTILE[7]])
	test(`a select truncates long labels to uniform height with full text on hover and keeps the last choice reachable (${JSON.stringify(value?.slice(0, 12))})`, async () => {
		const target = document.createElement('div');
		document.body.replaceChildren(target);
		const view = mount(Primitives, { target, props: { value: value ?? '', widths: [320] } });
		try {
			await expect
				.poll(() => target.querySelector('[data-in=block] [data-part=combobox] [role=combobox]'))
				.not.toBeNull();
			target
				.querySelector<HTMLElement>('[data-in=block] [data-part=combobox] [role=combobox]')
				?.click();
			await expect.poll(() => document.querySelector('[role=listbox]')).not.toBeNull();
			const list = document.querySelector<HTMLElement>('[role=listbox]');
			const panel = list?.parentElement;
			if (list == null || panel == null) throw new Error('The list did not open.');
			await expect.poll(() => list.querySelectorAll('[role=option]').length).toBe(3);
			expect(misrendered(panel)).toEqual([]);
			expect(box(panel).width).toBeLessThanOrEqual(window.innerWidth);
			// Options stay a uniform single-line height with ellipsis, zero horizontal overflow, and full text on hover.
			const options = list.querySelectorAll<HTMLElement>('[role=option]');
			const long = options[1],
				last = options[2];
			if (!long || !last) throw new Error('Missing select options');
			expect(long.textContent).toContain(`${value} two`);
			expect(long.querySelector('button')?.getAttribute('title')).toContain(`${value} two`);
			expect(Math.abs(box(long).height - box(last).height)).toBeLessThanOrEqual(1);
			expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth + 1);
			for (const option of options) {
				expect(option.scrollWidth).toBeLessThanOrEqual(option.clientWidth + 1);
				expect(option.scrollHeight).toBeLessThanOrEqual(option.clientHeight + 1);
			}
			last.scrollIntoView({ block: 'nearest' });
			await expect.poll(() => box(last).bottom).toBeLessThanOrEqual(box(list).bottom + 1);
			expect(box(last).top).toBeGreaterThanOrEqual(box(list).top - 1);
		} finally {
			await unmount(view);
			target.remove();
			document.body.replaceChildren();
			localStorage.clear();
		}
	});
