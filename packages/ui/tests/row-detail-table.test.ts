import './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { browser } from './view-fixture.ts';
import { mount, flushSync, tick, unmount } from 'svelte';
import Harness from './row-detail-table-harness.svelte';

it.live('renders row_detail immediately beneath matching rows and skips filtered rows', () =>
	browser(async () => {
		const target = document.body.appendChild(document.createElement('div'));
		const app = mount(Harness, { target });
		try {
			flushSync();
			await tick();
			const bodyRows = [...target.querySelectorAll('tbody > tr')];
			assert.equal(bodyRows.length, 5);
			assert.equal(bodyRows[1]?.getAttribute('data-row-detail'), 'o1');
			assert.equal(bodyRows[1]?.textContent?.includes('Line A'), true);
			assert.equal(bodyRows[1]?.textContent?.includes('Line B'), true);
			assert.equal(bodyRows[2]?.getAttribute('data-row-detail'), null);
			assert.equal(bodyRows[4]?.getAttribute('data-row-detail'), 'o3');
			assert.equal(bodyRows[4]?.textContent?.includes('Line C'), true);
		} finally {
			await unmount(app);
			target.remove();
			localStorage.clear();
		}
	})
);
