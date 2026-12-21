import './dom.ts';
import { addIcon } from '@iconify/svelte/dist/functions';
import { flushSync, mount, unmount } from 'svelte';
import { expect, it } from 'vitest';
import Icon from '../src/primitives/icon/iconify.svelte';

it('an icon holds its place until it is drawn, and is drawn once', async () => {
	const shown = () => {
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(Icon, { target, props: { icon: '@kit:late:star', class: 'size-4' } });
		flushSync();
		return { view, drawings: [...target.querySelectorAll('svg')] };
	};
	// a provider with no host of its own: nothing is asked for over the network
	const waiting = shown();
	expect(waiting.drawings.map((svg) => [svg.getAttribute('class'), svg.innerHTML])).toEqual([
		['shrink-0 size-4', '']
	]);
	addIcon('@kit:late:star', { body: '<path d="M0 0h1" />', width: 24, height: 24 });
	const drawn = shown();
	expect(drawn.drawings).toHaveLength(1);
	expect(drawn.drawings[0]?.querySelector('path')).not.toBeNull();
	await unmount(waiting.view);
	await unmount(drawn.view);
});
