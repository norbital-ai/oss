/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { flushSync, mount, unmount } from 'svelte';
import { ReadonlyMarkdown } from '@norbital-ai/ui';
import { required } from './support/required.ts';
import './support/shell.css';

it('a code word in text shows without the backticks it was typed with, on a ground of its own', async () => {
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const view = mount(ReadonlyMarkdown, {
		target,
		props: { value: 'The flag `service_due` is set.\n\n```\nplain block\n```' }
	});
	flushSync();
	try {
		await expect.poll(() => target.querySelectorAll('code').length).toBe(2);
		const [word, block] = [...target.querySelectorAll('code')].map(required);
		for (const code of [required(word), required(block)])
			for (const side of ['::before', '::after'])
				expect(['none', 'normal']).toContain(getComputedStyle(code, side).content);
		const clear = 'rgba(0, 0, 0, 0)';
		expect(getComputedStyle(required(word)).backgroundColor).not.toBe(clear);
		expect(getComputedStyle(required(block)).backgroundColor).toBe(clear);
	} finally {
		await unmount(view);
		target.remove();
	}
});
