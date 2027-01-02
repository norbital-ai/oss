/// <reference types="@vitest/browser-playwright" />
import { expect, it } from '@effect/vitest';
import { mount, tick, unmount } from 'svelte';
import { page } from 'vitest/browser';
import MotionHarness from './support/motion-harness.svelte';
import './support/shell.css';

it('animates AutoHeight and Surface auto_height cleanly and leaves overflow unclipped at rest', async () => {
	await page.viewport(1024, 900);
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(MotionHarness, { target });
	try {
		await tick();
		const box = target.querySelector<HTMLElement>('[data-testid="auto-height-box"]');
		const surface = target.querySelector<HTMLElement>('[data-testid="auto-height-surface"]');
		const toggleBox = target.querySelector<HTMLButtonElement>('[data-testid="toggle-auto-height"]');
		const toggleSurface = target.querySelector<HTMLButtonElement>('[data-testid="toggle-surface"]');
		if (!box || !surface || !toggleBox || !toggleSurface)
			throw new Error('Missing AutoHeight nodes');

		const initialBoxH = box.getBoundingClientRect().height;
		const initialSurfaceH = surface.getBoundingClientRect().height;
		expect(initialBoxH).toBeGreaterThan(20);
		expect(initialSurfaceH).toBeGreaterThan(20);

		toggleBox.click();
		await tick();
		await expect.poll(() => box.getBoundingClientRect().height).toBeGreaterThan(initialBoxH + 30);
		// Once settled, no persistent inline overflow clip remains.
		await expect.poll(() => box.getAnimations().length).toBe(0);
		expect(getComputedStyle(box).overflowY).toBe('visible');

		toggleSurface.click();
		await tick();
		await expect
			.poll(() => surface.getBoundingClientRect().height)
			.toBeGreaterThan(initialSurfaceH + 10);
		const track = surface.querySelector<HTMLElement>('[data-auto-height-track]');
		if (track === null) throw new Error('Missing Surface auto-height track');
		await expect.poll(() => track.getAnimations().length).toBe(0);
		expect(getComputedStyle(track).overflowY).toBe('visible');
	} finally {
		await unmount(view);
		target.remove();
	}
});

it('glides active indicators in SegmentedControl, TabStrip, and Tabs when switching selections', async () => {
	await page.viewport(1024, 900);
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(MotionHarness, { target });
	try {
		await tick();
		const segmented = target.querySelector<HTMLElement>('[data-testid="motion-segmented"]');
		if (segmented === null) throw new Error('Missing SegmentedControl');
		await expect.poll(() => segmented.getAttribute('data-indicator-ready')).toBe('true');

		const indicator = segmented.querySelector<HTMLElement>('[data-active-indicator]');
		if (indicator === null) throw new Error('Missing active indicator');
		const firstTransform = indicator.style.transform;

		const boardBtn = [...segmented.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
			(b) => b.textContent?.includes('Board')
		);
		if (boardBtn === undefined) throw new Error('Missing Board segment');
		boardBtn.click();
		await tick();
		await expect.poll(() => indicator.style.transform).not.toBe(firstTransform);

		const underlineList = target.querySelector<HTMLElement>('[data-tabs-variant="underline"]');
		if (underlineList === null) throw new Error('Missing underline TabStrip');
		await expect.poll(() => underlineList.getAttribute('data-indicator-ready')).toBe('true');
		const underlineBar = underlineList.querySelector<HTMLElement>('[data-active-indicator]');
		if (underlineBar === null) throw new Error('Missing underline indicator');
		const startBar = underlineBar.style.transform;
		const activeTab = [...underlineList.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
			(b) => b.textContent?.includes('Active')
		);
		activeTab?.click();
		await tick();
		await expect.poll(() => underlineBar.style.transform).not.toBe(startBar);
	} finally {
		await unmount(view);
		target.remove();
	}
});

it('navigates Carousel slides with buttons, morphing pill dots, and keyboard arrows', async () => {
	await page.viewport(430, 900);
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(MotionHarness, { target });
	try {
		await tick();
		const carousel = target.querySelector<HTMLElement>('[data-testid="motion-carousel"]');
		if (carousel === null) throw new Error('Missing Carousel');

		const dot0 = carousel.querySelector<HTMLButtonElement>('[data-carousel-dot="0"]');
		const dot1 = carousel.querySelector<HTMLButtonElement>('[data-carousel-dot="1"]');
		const nextBtn = carousel.querySelector<HTMLButtonElement>('[data-carousel-next]');
		const viewport = carousel.querySelector<HTMLElement>('[data-carousel-viewport]');
		if (!dot0 || !dot1 || !nextBtn || !viewport) throw new Error('Missing Carousel controls');

		expect(dot0.getAttribute('aria-selected')).toBe('true');
		expect(dot0.querySelector('span')?.className).toContain('w-5');
		expect(dot1.querySelector('span')?.className).toContain('w-1.5');
		const heightSlide0 = viewport.getBoundingClientRect().height;

		nextBtn.click();
		await tick();
		await expect.poll(() => dot1.getAttribute('aria-selected')).toBe('true');
		expect(dot1.querySelector('span')?.className).toContain('w-5');
		// auto_height adapts viewport height to the taller active slide instead of sizing to max(all slides)
		await expect
			.poll(() => viewport.getBoundingClientRect().height)
			.toBeGreaterThan(heightSlide0 + 30);
		const heightSlide1 = viewport.getBoundingClientRect().height;

		carousel.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
		await tick();
		const dot2 = carousel.querySelector<HTMLButtonElement>('[data-carousel-dot="2"]');
		await expect.poll(() => dot2?.getAttribute('aria-selected')).toBe('true');
		await expect
			.poll(() => viewport.getBoundingClientRect().height)
			.toBeLessThan(heightSlide1 - 30);
	} finally {
		await unmount(view);
		target.remove();
	}
});

it('morphs Sheet smoothly into full-screen mode and back on both phone and desktop without leaking view-transition-name', async () => {
	localStorage.removeItem('ui.sheet.motion-test-sheet');
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(MotionHarness, { target });
	try {
		await page.viewport(393, 852);
		await tick();
		target.querySelector<HTMLButtonElement>('[data-testid="open-motion-sheet"]')?.click();
		await tick();

		const panel = () => {
			const el = document.querySelector<HTMLElement>('[data-sheet-side]');
			if (el === null) throw new Error('Missing sheet panel');
			return el;
		};
		const expandBtn = () => {
			const el = document.querySelector<HTMLButtonElement>('[data-sheet-fullscreen]');
			if (el === null) throw new Error('Missing fullscreen button');
			return el;
		};

		expect(panel().hasAttribute('data-fullscreen')).toBe(false);
		expandBtn().click();
		await expect.poll(() => panel().dataset['fullscreen']).toBe('true');
		await expect.poll(() => panel().style.getPropertyValue('view-transition-name')).toBe('');
		expect(document.documentElement.dataset['sheetTransition']).toBeUndefined();
		expect(panel().offsetHeight).toBe(852);

		// Collapse back on desktop viewport as well
		await page.viewport(1280, 800);
		await tick();
		expandBtn().click();
		await expect.poll(() => panel().hasAttribute('data-fullscreen')).toBe(false);
		await expect.poll(() => panel().style.getPropertyValue('view-transition-name')).toBe('');
		expect(document.documentElement.dataset['sheetTransition']).toBeUndefined();
	} finally {
		await unmount(view);
		target.remove();
		await page.viewport(1280, 720);
	}
});

it('sizes mobile navigation Drawer to at least 3/4 viewport height and docks toasts at top so they never cover it', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const view = mount(MotionHarness, { target });
	try {
		await page.viewport(394, 852);
		await tick();
		target.querySelector<HTMLButtonElement>('[data-testid="fire-motion-toast"]')?.click();
		await tick();
		target.querySelector<HTMLButtonElement>('[data-testid="open-motion-drawer"]')?.click();
		await tick();

		const drawer = document.querySelector<HTMLElement>('[data-sheet-side="left"]');
		const toaster = document.querySelector<HTMLElement>('[data-toaster]');
		if (drawer === null || toaster === null) throw new Error('Missing drawer or toaster');

		// Drawer occupies at least 75dvh (~639px on 852px tall phone) even with only 2 nav links
		await expect.poll(() => drawer.getBoundingClientRect().height).toBeGreaterThanOrEqual(630);
		// Toast container flips to the top of the screen so it sits cleanly above the drawer scrim
		await expect.poll(() => toaster.getBoundingClientRect().top).toBeLessThan(40);
		expect(toaster.getBoundingClientRect().bottom).toBeLessThan(drawer.getBoundingClientRect().top);

		// Dialog.Content exposes data-slot="dialog-content" so mobile Toaster avoids covering it too,
		// and Progress value={null} renders an animated indeterminate indicator.
		document.querySelector<HTMLButtonElement>('[data-sheet-close]')?.click();
		await tick();
		target.querySelector<HTMLButtonElement>('[data-testid="open-motion-dialog"]')?.click();
		await tick();
		const dialog = document.querySelector<HTMLElement>('[data-slot="dialog-content"]');
		if (dialog === null) throw new Error('Missing dialog-content slot');
		await expect.poll(() => toaster.getBoundingClientRect().top).toBeLessThan(40);
		expect(
			target.querySelector('[data-testid="indeterminate-progress"] [data-progress-indeterminate]')
		).not.toBeNull();
	} finally {
		await unmount(view);
		target.remove();
		await page.viewport(1280, 720);
	}
});

it('persists width & full-screen keyed to root component across tunneling and direct URL mounts, and latches into full screen on desktop width & mobile height thresholds', async () => {
	localStorage.clear();
	await page.viewport(1280, 800);
	const pointer = (type: string, clientX: number, clientY: number) =>
		new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, clientX, clientY });

	// 1. Desktop: resize on page:operations/orders, tunnel across collections, verify direct reload & width latch
	let target = document.body.appendChild(document.createElement('div'));
	let view = mount(MotionHarness, {
		target,
		props: {
			sheetMemory: 'page:operations/orders',
			initialSheetOpen: true,
			sidebarWidth: '240px'
		}
	});
	try {
		await tick();
		const panel = () => {
			const el = document.querySelector<HTMLElement>('[data-sheet-side="right"]');
			if (el === null) throw new Error('Missing right sheet');
			return el;
		};
		const handle = () => {
			const el = document.querySelector<HTMLElement>('[data-sheet-resize]');
			if (el === null) throw new Error('Missing desktop resize handle');
			return el;
		};

		// Drag wider from 640px to 760px (below 84% latch threshold of 874px on 1040px pane)
		const startW = panel().offsetWidth;
		const deltaTo760 = 760 - startW;
		handle().dispatchEvent(pointer('pointerdown', 640, 300));
		window.dispatchEvent(pointer('pointermove', 640 - deltaTo760, 300));
		window.dispatchEvent(pointer('pointerup', 640 - deltaTo760, 300));
		await expect.poll(() => panel().offsetWidth).toBe(760);
		expect(panel().hasAttribute('data-fullscreen')).toBe(false);
		expect(JSON.parse(localStorage.getItem('ui.sheet.page:operations/orders') ?? '{}')).toEqual({
			width: 760,
			full: false
		});

		// Tunnel into a different collection (orders -> shipments): width stays locked at 760px!
		target.querySelector<HTMLButtonElement>('[data-testid="tunnel-sheet-child"]')?.click();
		await tick();
		expect(target.querySelector('[data-testid="sheet-model"]')?.textContent).toContain('shipments');
		expect(panel().offsetWidth).toBe(760);

		// Simulate opening directly from URL: unmount and fresh-mount with initialSheetOpen=true
		await unmount(view);
		target.remove();
		target = document.body.appendChild(document.createElement('div'));
		view = mount(MotionHarness, {
			target,
			props: {
				sheetMemory: 'page:operations/orders',
				initialSheetOpen: true,
				sidebarWidth: '240px'
			}
		});
		await tick();
		expect(panel().offsetWidth).toBe(760);
		expect(panel().hasAttribute('data-fullscreen')).toBe(false);

		// Drag across the 84% latch threshold (available = 1040px -> latchAt = 874px):
		// latches IMMEDIATELY mid-drag (before pointerup) and preserves pre-latch width (760px)!
		handle().dispatchEvent(pointer('pointerdown', 520, 300));
		window.dispatchEvent(pointer('pointermove', 520 - 150, 300)); // 760 + 150 = 910 >= 874 -> latch!
		await expect.poll(() => panel().dataset['fullscreen']).toBe('true');
		window.dispatchEvent(pointer('pointerup', 520 - 150, 300));
		expect(JSON.parse(localStorage.getItem('ui.sheet.page:operations/orders') ?? '{}')).toEqual({
			width: 760,
			full: true
		});

		// Direct URL mount restores full-screen INSTANTLY (zero entry fade/slide animation on refresh!),
		// hides drag handles in full-screen mode, and collapsing restores pre-latch 760px with handles back!
		await unmount(view);
		target.remove();
		target = document.body.appendChild(document.createElement('div'));
		view = mount(MotionHarness, {
			target,
			props: {
				sheetMemory: 'page:operations/orders',
				initialSheetOpen: true,
				sheetInstant: true,
				sidebarWidth: '240px'
			}
		});
		await tick();
		expect(panel().dataset['fullscreen']).toBe('true');
		expect(panel().getAnimations().length).toBe(0);
		expect(getComputedStyle(panel()).opacity).toBe('1');
		// Both desktop resize handle and mobile grabber are removed in full-screen mode
		expect(document.querySelector('[data-sheet-resize]')).toBeNull();
		expect(document.querySelector('[data-sheet-grabber]')).toBeNull();

		document.querySelector<HTMLButtonElement>('[data-sheet-fullscreen]')?.click();
		await expect.poll(() => panel().hasAttribute('data-fullscreen')).toBe(false);
		await expect.poll(() => panel().offsetWidth).toBe(760);
		expect(document.querySelector('[data-sheet-resize]')).not.toBeNull();

		// A different root page component keeps its own independent default width & full state
		await unmount(view);
		target.remove();
		target = document.body.appendChild(document.createElement('div'));
		view = mount(MotionHarness, {
			target,
			props: {
				sheetMemory: 'page:dispatch/bay-4',
				initialSheetOpen: true,
				sidebarWidth: '240px'
			}
		});
		await tick();
		expect(panel().hasAttribute('data-fullscreen')).toBe(false);
		expect(panel().offsetWidth).not.toBe(760);

		// 2. Mobile height latching: drag down to ~620px, then drag up past 86% (733px on 852px)
		// latches IMMEDIATELY mid-drag (before pointerup)!
		await unmount(view);
		target.remove();
		await page.viewport(394, 852);
		localStorage.clear();
		target = document.body.appendChild(document.createElement('div'));
		view = mount(MotionHarness, {
			target,
			props: {
				sheetMemory: 'page:operations/orders',
				initialSheetOpen: true
			}
		});
		await tick();
		const grabber = () => {
			const el = document.querySelector<HTMLElement>('[data-sheet-grabber]');
			if (el === null) throw new Error('Missing mobile grabber');
			return el;
		};
		const mobileStartH = panel().offsetHeight;
		grabber().dispatchEvent(pointer('pointerdown', 197, 300));
		window.dispatchEvent(pointer('pointermove', 197, 450)); // drag down 150px
		window.dispatchEvent(pointer('pointerup', 197, 450));
		await expect.poll(() => panel().offsetHeight).toBe(mobileStartH - 150);
		expect(panel().hasAttribute('data-fullscreen')).toBe(false);

		// Drag upward past 86% (733px) without reaching top of screen -> latches immediately mid-drag!
		const loweredH = panel().offsetHeight;
		const dragUpNeeded = 748 - loweredH;
		grabber().dispatchEvent(pointer('pointerdown', 197, 450));
		window.dispatchEvent(pointer('pointermove', 197, 450 - dragUpNeeded));
		await expect.poll(() => panel().dataset['fullscreen']).toBe('true');
		window.dispatchEvent(pointer('pointerup', 197, 450 - dragUpNeeded));
		expect(panel().offsetHeight).toBe(852);
		expect(document.querySelector('[data-sheet-grabber]')).toBeNull();
	} finally {
		await unmount(view);
		target.remove();
		localStorage.clear();
		await page.viewport(1280, 720);
	}
});
