import assert from 'node:assert/strict';
import { it } from '@effect/vitest';
import { pickerFrame, popoverAlignment } from '../src/kinds/popover-alignment.svelte.js';

it('calendar panels prefer the full field edge that fits the viewport', () => {
	assert.equal(popoverAlignment({ left: 80, right: 280 }, 294, 900), 'start');
	assert.equal(popoverAlignment({ left: 640, right: 870 }, 294, 900), 'end');
	assert.equal(popoverAlignment({ left: 640, right: 870 }, 546, 900), 'end');
	assert.equal(popoverAlignment({ left: 80, right: 780 }, 294, 900), 'start');
});

it('oversized or clipped calendars retain native collision clamping', () => {
	assert.equal(popoverAlignment({ left: 80, right: 280 }, 546, 390), 'start');
	assert.equal(popoverAlignment({ left: -20, right: 180 }, 294, 390), 'start');
	assert.equal(popoverAlignment({ left: 190, right: 390 }, 294, 390, 0), 'end');
});

it('a picker inside an input group hangs its panel from the group, not from its own part of it', () => {
	const group = document.createElement('div');
	group.dataset['slot'] = 'input-group';
	const control = group.appendChild(document.createElement('div'));
	const field = control.appendChild(document.createElement('button'));
	const alone = document.createElement('button');
	assert.equal(pickerFrame(field), group);
	assert.equal(pickerFrame(alone), alone);
	assert.equal(pickerFrame(null), null);
});
