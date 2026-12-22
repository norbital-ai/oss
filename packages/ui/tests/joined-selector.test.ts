import './dom.ts';
import { flushSync, mount, tick, unmount, type ComponentProps } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { coarsePointer } from '../src/primitives/utils.ts';
import { element } from './elements.ts';
import Joined from './joined-selector-harness.svelte';

const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const dispose of mounted.splice(0)) await dispose();
});
const settle = async () => {
	for (let i = 0; i < 3; i++) {
		await tick();
		flushSync();
	}
};
async function show(props: ComponentProps<typeof Joined> = {}) {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(Joined, { target, props });
	mounted.push(() => unmount(view));
	await settle();
	return view;
}
const trigger = (id: string) => element<HTMLButtonElement>(document, `#${id}`);
const open = () =>
	['basis', 'view', 'month'].filter((id) => trigger(id).getAttribute('aria-expanded') === 'true');
const panels = () => document.querySelectorAll('[data-slot="popover-content"]').length;
const search = () => element<HTMLInputElement>(document, '[data-slot="popover-content"] input');
const focused = () => document.activeElement;

/** A press as a browser sends it: the button goes down, taking the focus, then the click. */
async function press(id: string, pointerType = 'mouse') {
	const at = trigger(id);
	at.dispatchEvent(new PointerEvent('pointerdown', { pointerType, bubbles: true }));
	at.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
	at.focus();
	at.click();
	await settle();
}
async function hover(id: string) {
	trigger(id).dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }));
	await settle();
}
/** A key where the focus is; returns whether something took it from the browser. */
async function key(name: string) {
	const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
	(focused() ?? document.body).dispatchEvent(event);
	await settle();
	return event.defaultPrevented;
}

it('one click goes to any segment and back: no click is swallowed, no panel stays behind', async () => {
	await show();
	await press('basis');
	expect(open()).toEqual(['basis']);
	await press('view');
	expect(open()).toEqual(['view']);
	expect(panels()).toBe(1);
	await press('basis');
	expect(open()).toEqual(['basis']);
	await press('month');
	expect(open()).toEqual(['month']);
	expect(panels()).toBe(1);
	await press('month');
	expect(open()).toEqual([]);
});

it('a mouse moved onto a neighbour changes nothing: a panel is taken by a press', async () => {
	await show();
	await hover('view');
	expect(open()).toEqual([]);
	await press('basis');
	await hover('view');
	expect(open()).toEqual(['basis']);
	await press('view');
	expect(open()).toEqual(['view']);
	expect(focused()).toBe(search());
	await press('view');
	expect(open()).toEqual([]);
});

it('a panel comes in from the side of its segment, and enters and leaves by itself otherwise', async () => {
	await show();
	const motion = () => element(document, '[data-slot="popover-content"]').dataset['motion'];
	await press('basis');
	expect(motion()).toBeUndefined();
	await press('month');
	expect(motion()).toBe('from-right');
	await key('ArrowLeft');
	expect(motion()).toBe('from-left');
	await key('Escape');
	await press('view');
	expect(motion()).toBeUndefined();
});

it('Left and Right take the open panel along the row and round its ends', async () => {
	await show();
	await press('basis');
	await key('ArrowRight');
	expect(open()).toEqual(['view']);
	expect(focused()).toBe(search());
	await key('ArrowRight');
	expect(open()).toEqual(['month']);
	await key('ArrowRight');
	expect(open()).toEqual(['basis']);
	await key('ArrowLeft');
	expect(open()).toEqual(['month']);
	expect(panels()).toBe(1);
});

it('Left and Right stay with typed text and with a calendar grid', async () => {
	await show();
	await press('view');
	search().value = 'cus';
	search().dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(await key('ArrowLeft')).toBe(false);
	expect(open()).toEqual(['view']);
	search().value = '';
	search().dispatchEvent(new Event('input', { bubbles: true }));
	await settle();
	expect(await key('ArrowRight')).toBe(true);
	expect(open()).toEqual(['month']);
	element(document, '[data-unit="2026-06-01"]').focus();
	await key('ArrowRight');
	expect(open()).toEqual(['month']);
	expect(focused()?.getAttribute('data-unit')).toBe('2026-07-01');
});

it('Escape closes the panel wherever it came from and returns the focus to its trigger', async () => {
	await show();
	await press('basis');
	await key('ArrowRight');
	await key('Escape');
	expect(open()).toEqual([]);
	expect(focused()).toBe(trigger('view'));
	// back to a segment that stands before the one it leaves
	await press('month');
	await press('basis');
	await key('Escape');
	expect(open()).toEqual([]);
	expect(focused()).toBe(trigger('basis'));
	// from inside the month grid, which never held the trigger
	await press('month');
	element(document, '[data-unit="2026-06-01"]').focus();
	await key('Escape');
	expect(open()).toEqual([]);
	expect(focused()).toBe(trigger('month'));
});

it('a finger switches with one tap', async () => {
	vi.spyOn(coarsePointer, 'current', 'get').mockReturnValue(true);
	await show();
	await press('basis', 'touch');
	await press('view', 'touch');
	expect(open()).toEqual(['view']);
	expect(panels()).toBe(1);
	// the search box is not focused, so no on-screen keyboard rises over the list
	expect(focused()?.getAttribute('role')).toBe('listbox');
	await press('view', 'touch');
	expect(open()).toEqual([]);
});

it('one frame holds the focus ring while any of its panels is open, and only the open segment is marked', async () => {
	await show();
	const group = element(document, '[data-slot="input-group"]');
	const marked = () =>
		[...group.querySelectorAll('[data-state="open"]')].map((segment) => segment.id);
	expect(group.dataset['state']).toBe('closed');
	await press('basis');
	expect(group.contains(focused())).toBe(false);
	expect(group.dataset['state']).toBe('open');
	expect(marked()).toEqual(['basis']);
	await press('month');
	expect(group.dataset['state']).toBe('open');
	expect(marked()).toEqual(['month']);
	await key('Escape');
	expect(group.dataset['state']).toBe('closed');
	expect(marked()).toEqual([]);
});

it('choosing in one segment closes the group; the next opens on its own', async () => {
	await show();
	await press('basis');
	await press('month');
	element(document, '[data-unit="2026-06-01"]').click();
	await settle();
	expect(open()).toEqual([]);
	expect(trigger('month').textContent).toContain('June 2026');
	await press('view');
	expect(open()).toEqual(['view']);
});

it('the arrows follow the order on screen, whichever segment was mounted last', async () => {
	const view = await show();
	view.remount_view();
	await settle();
	await press('basis');
	await key('ArrowRight');
	expect(open()).toEqual(['view']);
	await key('ArrowRight');
	expect(open()).toEqual(['month']);
});

it('a disabled segment is passed over by the arrows', async () => {
	await show({ view_disabled: true });
	await press('basis');
	await key('ArrowRight');
	expect(open()).toEqual(['month']);
});

it('a picker inside an open panel is no segment: its list opens over the panel and closes back to it', async () => {
	await show({ precision: 'day' });
	const calendar = element(document, '#month [data-segment="trigger"]');
	calendar.click();
	await settle();
	const months = element(document, '[data-slot="popover-content"] [aria-label="Month"]');
	months.click();
	await settle();
	expect(panels()).toBe(2);
	expect(await key('ArrowRight')).toBe(false);
	expect(calendar.getAttribute('aria-expanded')).toBe('true');
	await key('Escape');
	expect(panels()).toBe(1);
	expect(focused()).toBe(months);
	await key('Escape');
	expect(panels()).toBe(0);
	expect(focused()).toBe(calendar);
});
