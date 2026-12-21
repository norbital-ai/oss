import './dom.ts';
import { expect, it } from 'vitest';
import {
	DISCLOSURE_DURATION,
	DISCLOSURE_EASING,
	disclosure_slide,
	symmetric_ease
} from '../src/behaviors/motion.ts';

it('symmetric_ease moves identically on open and close', () => {
	expect(symmetric_ease(0)).toBe(0);
	expect(symmetric_ease(0.5)).toBe(0.5);
	expect(symmetric_ease(1)).toBe(1);
	for (const t of [0.1, 0.2, 0.25, 0.3, 0.4]) {
		expect(symmetric_ease(t) + symmetric_ease(1 - t)).toBeCloseTo(1, 10);
	}
	// Starts gently (does not jump to >50% in the first 25% of time)
	expect(symmetric_ease(0.25)).toBeLessThan(0.2);
	expect(DISCLOSURE_DURATION).toBe(180);
	expect(DISCLOSURE_EASING).toBe('cubic-bezier(0.45, 0, 0.55, 1)');
});

it('disclosure_slide applies symmetric_ease to both size and opacity', () => {
	const el = document.createElement('div');
	el.style.height = '200px';
	el.style.opacity = '1';
	document.body.appendChild(el);
	try {
		const cfg = disclosure_slide(el);
		expect(cfg.easing).toBe(symmetric_ease);
		const atQuarter = cfg.css?.(0.25, 0.75) ?? '';
		const atThreeQuarters = cfg.css?.(0.75, 0.25) ?? '';
		expect(atQuarter).toContain('opacity: 0.25');
		expect(atThreeQuarters).toContain('opacity: 0.75');
		expect(atQuarter).toContain('height: 50px');
		expect(atThreeQuarters).toContain('height: 150px');
	} finally {
		el.remove();
	}
});
