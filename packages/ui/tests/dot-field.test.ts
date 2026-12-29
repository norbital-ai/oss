import { describe, expect, it, onTestFinished, vi } from '@effect/vitest';
import { flushSync, mount, unmount } from 'svelte';
import { measureFit, type DotGeometry } from '../src/brand/dot-field.js';
import { accretion_disc_geometry } from '../src/brand/accretion-geometry.js';
import { AccretionDisc, NorbiusStrip } from '../src/brand/index.ts';
import { norbiusStripGeometry } from '../src/brand/norbius-geometry.js';

function bounded_geometry<Seed, State extends string>(geometry: DotGeometry<Seed, State>): void {
	for (const size of [16, 24, 96]) {
		const seeds = geometry.layout(size);
		expect(seeds.length).toBeGreaterThan(0);
		for (const state of geometry.states) {
			const fit = measureFit(geometry, seeds, state);
			expect(Object.values(fit).every(Number.isFinite)).toBe(true);
			expect(fit.scale).toBeGreaterThan(0);
			for (const face of geometry.faces?.(seeds, state) ?? [])
				for (const index of face) {
					expect(Number.isInteger(index)).toBe(true);
					expect(seeds[index]).not.toBeUndefined();
				}
		}
	}
}

describe('dot field geometry', () => {
	it('measures visible particles with their actual seed and stable index', () => {
		const seeds = [
			{ x: 2, y: 3, vis: 1 },
			{ x: 6, y: 7, vis: 1 },
			{ x: 1000, y: 1000, vis: 0 }
		];
		const visited = new Map<number, (typeof seeds)[number]>();
		const states = new Set<string>();
		const geometry: DotGeometry<(typeof seeds)[number], 'ready'> = {
			states: ['ready'],
			layout: () => seeds,
			point(state, seed, index) {
				visited.set(index, seed);
				states.add(state);
				return { ...seed, z: 0, light: 1, accent: 0, boost: 0 };
			}
		};
		expect(measureFit(geometry, seeds, 'ready')).toEqual({ cx: 4, cy: 5, scale: 0.5 });
		expect([...visited]).toEqual([...seeds.entries()]);
		expect([...states]).toEqual(['ready']);
	});

	it('keeps real mark states finite and every ribbon face within its seed layout', () => {
		bounded_geometry(norbiusStripGeometry);
		bounded_geometry(accretion_disc_geometry);
	});
});

/**
 * Stands in for the 2D canvas happy-dom lacks: it takes every call and draws nothing, and counts the
 * frames each canvas clears.
 */
function counted_frames(): Map<HTMLCanvasElement, number> {
	const cleared = new Map<HTMLCanvasElement, number>();
	const pixel = { data: new Uint8ClampedArray([0, 0, 0, 255]) };
	const native = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'getContext');
	if (native === undefined) throw new Error('The canvas has no getContext to stand in for.');
	Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
		configurable: true,
		value(this: HTMLCanvasElement) {
			return new Proxy(
				{},
				{
					get: (_, key) =>
						key === 'getImageData'
							? () => pixel
							: () => {
									if (key === 'clearRect') cleared.set(this, (cleared.get(this) ?? 0) + 1);
								},
					set: () => true
				}
			);
		}
	});
	onTestFinished(() => {
		Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', native);
	});
	return cleared;
}

/** The animation frames the page asks for, run by hand. */
function hand_frames() {
	const pending = new Map<number, FrameRequestCallback>();
	let id = 0;
	let now = 1000;
	vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
		id += 1;
		pending.set(id, callback);
		return id;
	});
	vi.stubGlobal('cancelAnimationFrame', (frame: number) => {
		pending.delete(frame);
	});
	return {
		get pending() {
			return pending.size;
		},
		/** Runs the frames asked for so far, one display frame on. */
		run() {
			now += 16;
			const due = [...pending.values()];
			pending.clear();
			for (const callback of due) callback(now);
		}
	};
}

describe('dot field frames', () => {
	it('holds a resting mark still until its state or the pointer moves it', async () => {
		const cleared = counted_frames();
		const frames = hand_frames();
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(NorbiusStrip, { target, props: { size: 20 } });
		try {
			flushSync();
			const root = target.querySelector<HTMLElement>('.norbital-norbius-strip');
			const canvas = root?.querySelector('canvas');
			if (!root || !canvas) throw new Error('The mark did not render.');
			const drawn = () => cleared.get(canvas) ?? 0;

			// ready: one still frame, and no frame asked for after it
			frames.run();
			expect(drawn()).toBe(1);
			expect(frames.pending).toBe(0);

			// working: frame after frame, once the attribute's observer reports on its microtask
			root.setAttribute('data-state', 'working');
			await Promise.resolve();
			for (let i = 0; i < 5; i += 1) frames.run();
			expect(drawn()).toBe(6);
			expect(frames.pending).toBe(1);

			// back to ready: the change plays out, then the mark holds still again
			root.setAttribute('data-state', 'ready');
			await Promise.resolve();
			for (let i = 0; i < 30 && frames.pending > 0; i += 1) frames.run();
			expect(frames.pending).toBe(0);
			const resting = drawn();
			frames.run();
			expect(drawn()).toBe(resting);

			// the pointer on it moves it, and off it the mark stops on its next frame
			root.dispatchEvent(new Event('pointerenter'));
			for (let i = 0; i < 3; i += 1) frames.run();
			expect(drawn()).toBe(resting + 3);
			expect(frames.pending).toBe(1);
			root.dispatchEvent(new Event('pointerleave'));
			frames.run();
			expect(frames.pending).toBe(0);
		} finally {
			unmount(view);
		}
	});

	it('keeps a mark with no resting state moving', () => {
		const cleared = counted_frames();
		const frames = hand_frames();
		const target = document.body.appendChild(document.createElement('div'));
		const view = mount(AccretionDisc, { target, props: { size: 20 } });
		try {
			flushSync();
			const canvas = target.querySelector('canvas');
			if (!canvas) throw new Error('The disc did not render.');
			for (let i = 0; i < 3; i += 1) frames.run();
			expect(cleared.get(canvas)).toBe(3);
			expect(frames.pending).toBe(1);
		} finally {
			unmount(view);
		}
	});
});
