/// <reference types="@vitest/browser-playwright" />
import { afterEach, expect, it } from '@effect/vitest';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';
import { flushSync, mount, tick, unmount } from 'svelte';
import { page } from 'vitest/browser';
import type { UiContext } from '@norbital-ai/ui';
import Harness from './support/structured-form-geometry.svelte';
import { required } from './support/required.ts';
import './support/shell.css';

let dispose: (() => Promise<void>) | undefined;

afterEach(async () => {
	await dispose?.();
	dispose = undefined;
});

async function mountHarness() {
	await page.viewport(1200, 900);
	document.documentElement.classList.add('dark');
	localStorage.clear();
	const runtime = ManagedRuntime.make(Layer.empty);
	const stopEdge = mount_edge(runtime);
	const ctx: UiContext = {
		ui: {
			kinds: {
				catalog: {},
				query: () => Effect.succeed({}),
				locale: 'en',
				zone: 'UTC',
				currency: 'SGD'
			}
		}
	};
	const target = document.createElement('div');
	document.body.replaceChildren(target);
	const app = mount(Harness, { target, props: { ctx } });
	for (let i = 0; i < 3; i++) {
		flushSync();
		await tick();
	}
	await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
	dispose = async () => {
		await unmount(app);
		await stopEdge();
		target.remove();
		document.documentElement.classList.remove('dark');
	};
	return target;
}

it('form labels are small and muted, sole matching section labels are suppressed, and StructuredData enforces single-rail alignment across scalars, nested objects, and tables', async () => {
	const target = await mountHarness();

	// 1. FieldControl and Label both use small muted typography distinct from data values
	const codeLabel = required(target.querySelector<HTMLElement>('#geom-code-label'));
	const bareLabel = required(target.querySelector<HTMLElement>('[data-bare-label]'));
	const dataValue = required(target.querySelector<HTMLElement>('[data-data-value]'));
	const codeLabelStyle = getComputedStyle(codeLabel);
	const bareLabelStyle = getComputedStyle(bareLabel);
	const dataStyle = getComputedStyle(dataValue);
	expect(codeLabelStyle.fontSize).toBe('12px');
	expect(codeLabelStyle.fontWeight).toBe('510');
	expect(bareLabelStyle.fontSize).toBe('12px');
	expect(bareLabelStyle.fontWeight).toBe('510');
	expect(codeLabelStyle.color).toBe(bareLabelStyle.color);
	expect(codeLabelStyle.color).not.toBe(dataStyle.color);
	expect(parseFloat(codeLabelStyle.fontSize)).toBeLessThan(parseFloat(dataStyle.fontSize));

	// 2. Duplicate inner label inside a sole-field Section is suppressed (sr-only, no visible row)
	const readsLabel = required(target.querySelector<HTMLElement>('#geom-reads-label'));
	expect(readsLabel.classList.contains('sr-only')).toBe(true);
	expect(readsLabel.getBoundingClientRect().width).toBeLessThanOrEqual(1);

	// 3. StructuredData: separated Level-1 cards with external headers above each block,
	//    scalars packed first, consistent single-rail inner card alignment, and zero nested cards
	const conversions = required(target.querySelector<HTMLElement>('[data-conversions]'));
	const root = required(conversions.querySelector<HTMLElement>('.structured-root'));
	const nestedDetails = [
		...conversions.querySelectorAll<HTMLDetailsElement>('details.structured-nested')
	];
	expect(nestedDetails).toHaveLength(3);
	const day = required(nestedDetails[0]);
	const hour = required(nestedDetails[1]);
	const rounding = required(nestedDetails[2]);

	const daySummary = required(day.querySelector<HTMLElement>(':scope > summary'));
	const hourSummary = required(hour.querySelector<HTMLElement>(':scope > summary'));
	const roundingSummary = required(rounding.querySelector<HTMLElement>(':scope > summary'));
	const dayTitle = required(daySummary.querySelector<HTMLElement>('.structured-block-title'));
	const hourTitle = required(hourSummary.querySelector<HTMLElement>('.structured-block-title'));
	const roundingTitle = required(
		roundingSummary.querySelector<HTMLElement>('.structured-block-title')
	);
	const dayTitleStyle = getComputedStyle(dayTitle);
	expect(dayTitleStyle.fontSize).toBe('12px');
	expect(dayTitleStyle.fontWeight).toBe('510');
	expect(dayTitleStyle.color).toBe(dataStyle.color);

	// Depth-1 block headers align flush to the root left edge, with clear vertical separation between blocks
	const rootLeft = root.getBoundingClientRect().left;
	expect(Math.abs(dayTitle.getBoundingClientRect().left - rootLeft)).toBeLessThanOrEqual(0.5);
	expect(Math.abs(hourTitle.getBoundingClientRect().left - rootLeft)).toBeLessThanOrEqual(0.5);
	expect(Math.abs(roundingTitle.getBoundingClientRect().left - rootLeft)).toBeLessThanOrEqual(0.5);
	expect(hourSummary.getBoundingClientRect().top).toBeGreaterThan(
		day.getBoundingClientRect().bottom
	);
	expect(roundingSummary.getBoundingClientRect().top).toBeGreaterThan(
		hour.getBoundingClientRect().bottom
	);

	// Inner card fields across root scalars and depth-1 cards share one exact inner rail
	const prorationLabel = required(
		conversions.querySelector<HTMLElement>(
			'[data-schema-field="conversions.proration"] [id$="-label"]'
		)
	);
	const daysLabel = required(
		conversions.querySelector<HTMLElement>(
			'[data-schema-field="conversions.day.days"] [id$="-label"]'
		)
	);
	const modeLabel = required(
		conversions.querySelector<HTMLElement>(
			'[data-schema-field="conversions.rounding.mode"] [id$="-label"]'
		)
	);
	const innerRailX = prorationLabel.getBoundingClientRect().left;
	expect(Math.abs(daysLabel.getBoundingClientRect().left - innerRailX)).toBeLessThanOrEqual(0.5);
	expect(Math.abs(modeLabel.getBoundingClientRect().left - innerRailX)).toBeLessThanOrEqual(0.5);

	// 4. Depth 2 sub-row sits inside its depth-1 card on the exact same inner rail (zero card-in-card)
	const deep = required(target.querySelector<HTMLElement>('[data-deep]'));
	const outer = required(deep.querySelector<HTMLDetailsElement>('details.structured-nested'));
	const outerCard = required(outer.querySelector<HTMLElement>(':scope > .structured-block-card'));
	const inner = required(outerCard.querySelector<HTMLDetailsElement>('details.structured-nested'));
	const innerTitle = required(
		inner.querySelector<HTMLElement>(':scope > summary .structured-block-title')
	);
	const leafLabel = required(
		deep.querySelector<HTMLElement>('[data-schema-field="deep.outer.inner.leaf"] [id$="-label"]')
	);
	expect(
		Math.abs(leafLabel.getBoundingClientRect().left - innerTitle.getBoundingClientRect().left)
	).toBeLessThanOrEqual(0.5);

	// 5. Embedded table inside a depth-1 block has a clean external header above the table card
	const tabled = required(target.querySelector<HTMLElement>('[data-tabled]'));
	const tiersDetails = required(
		tabled.querySelector<HTMLDetailsElement>('details.structured-nested')
	);
	const tiersSummary = required(tiersDetails.querySelector<HTMLElement>(':scope > summary'));
	const tiersCard = required(
		tiersDetails.querySelector<HTMLElement>(':scope > .structured-block-card')
	);
	expect(getComputedStyle(tiersSummary).backgroundColor).toBe('rgba(0, 0, 0, 0)');
	expect(tiersCard.getBoundingClientRect().top).toBeGreaterThan(
		tiersSummary.getBoundingClientRect().bottom
	);
});
