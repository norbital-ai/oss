import './dom.ts';
import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { browser, required } from './view-fixture.ts';
import {
	computeTrailingCollapse,
	computeVisibleCount,
	countHiddenActive
} from '../src/behaviors/overflow.kernel.ts';

const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./scope-bar-harness.svelte');

const settle = async () => {
	for (let i = 0; i < 4; i++) {
		flushSync();
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
};

it('overflow kernel fits maximal prefix, counts hidden active filters, and avoids collapse oscillation', () => {
	assert.equal(computeVisibleCount(400, [100, 120, 90], 40, 8), 3);
	assert.equal(computeVisibleCount(290, [100, 120, 90], 40, 8), 2);
	assert.equal(computeVisibleCount(180, [100, 120, 90], 40, 8), 1);
	assert.equal(computeVisibleCount(80, [100, 120, 90], 40, 8), 0);
	assert.equal(
		countHiddenActive([false, true, true], 1, (x) => x),
		2
	);
	assert.equal(
		computeTrailingCollapse({ room: 100, neededWidth: 160, currentlyCollapsed: false }),
		true
	);
	assert.equal(
		computeTrailingCollapse({ room: 164, neededWidth: 160, currentlyCollapsed: true }),
		true
	);
	assert.equal(
		computeTrailingCollapse({ room: 170, neededWidth: 160, currentlyCollapsed: true }),
		false
	);
});

it.live(
	'ScopeBar compacts overflowing controls into More popover with active count and unique DOM IDs',
	() =>
		browser(async () => {
			const client = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
			const offset = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
			const rect = HTMLElement.prototype.getBoundingClientRect;

			const widthFor = (el: HTMLElement): number => {
				if (el.hasAttribute('data-scope-bar')) return 180;
				if (el.hasAttribute('data-scope-item')) return 110;
				if (el.hasAttribute('data-scope-more')) return 44;
				return 100;
			};
			Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
				configurable: true,
				get(this: HTMLElement) {
					return widthFor(this);
				}
			});
			Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
				configurable: true,
				get(this: HTMLElement) {
					return widthFor(this);
				}
			});
			HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement): DOMRect {
				const w = widthFor(this);
				return {
					width: w,
					height: 32,
					top: 0,
					left: 0,
					right: w,
					bottom: 32,
					x: 0,
					y: 0,
					toJSON() {
						return {};
					}
				};
			};

			const target = document.body.appendChild(document.createElement('div'));
			const app = mount(Harness, {
				target,
				props: { showActive: false, periodActive: true, riskActive: true }
			});
			try {
				await settle();
				// Room = 180, items = [110, 110, 110], trigger = 44 -> only 1 item fits inline; 2 folded
				const visibleItems = target.querySelectorAll('[data-scope-item]');
				assert.equal(visibleItems.length, 1);
				const moreBtn = required(target.querySelector<HTMLButtonElement>('[data-scope-more]'));
				assert.equal(moreBtn.getAttribute('data-active-count'), '2');
				// Single mount: zero duplicate IDs in document
				assert.equal(document.querySelectorAll('#scope-show-btn').length, 1);
				assert.equal(document.querySelectorAll('#scope-period-btn').length, 0);
				moreBtn.click();
				await settle();
				assert.equal(document.querySelectorAll('#scope-period-btn').length, 1);
				assert.equal(document.querySelectorAll('#scope-risk-btn').length, 1);
			} finally {
				await unmount(app);
				target.remove();
				if (client) Object.defineProperty(HTMLElement.prototype, 'clientWidth', client);
				if (offset) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', offset);
				HTMLElement.prototype.getBoundingClientRect = rect;
			}
		})
);
