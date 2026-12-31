// @vitest-environment happy-dom
import { mount, unmount } from 'svelte';
import { expect, test } from 'vitest';
import {
	carried_contexts,
	open_record,
	remember_create,
	remembered_create
} from '../src/record/navigation.ts';
import RecordNavigationHarness from './record-navigation-harness.svelte';

test('opening a stacked record preserves its presets until the intended sheet takes them', () => {
	history.replaceState({}, '', '/?record=leave_catalog_entry/original');
	const contexts = new Map([[Symbol('preset'), { activity: 'REVERSAL' }]]);
	open_record('leave_catalog_entry', 'new', contexts);
	expect(carried_contexts('leave_catalog_entry', 'original')).toBeUndefined();
	expect(carried_contexts('leave_catalog_entry', 'new')).toBe(contexts);
	expect(carried_contexts('leave_catalog_entry', 'new')).toBeUndefined();
});

test('open_record accepts options ({ values, on_created, contexts }) and exposes create_values and on_created_callback', async () => {
	history.replaceState({}, '', '/');
	const extraKey = Symbol('scope');
	const createdIds: string[] = [];
	open_record('tasks', 'new', {
		values: { project: 'proj_1', count: 3 },
		on_created: (id) => createdIds.push(id),
		contexts: new Map([[extraKey, 'scoped']])
	});

	const carried = carried_contexts('tasks', 'new');
	expect(carried).toBeDefined();
	expect(carried?.get(extraKey)).toBe('scoped');

	const target = document.body.appendChild(document.createElement('div'));
	let observed:
		| {
				values: Partial<{ project: string; count: number }>;
				on_created: ((id: string) => void) | undefined;
		  }
		| undefined;
	const app = mount(RecordNavigationHarness, {
		target,
		context: carried === undefined ? undefined : new Map(carried),
		props: {
			on_read: (result) => {
				observed = result;
			}
		}
	});
	try {
		expect(observed?.values).toEqual({ project: 'proj_1', count: 3 });
		expect(typeof observed?.on_created).toBe('function');
		observed?.on_created?.('task_42');
		expect(createdIds).toEqual(['task_42']);
	} finally {
		await unmount(app);
		target.remove();
	}

	// Without carried options, defaults stay clean.
	const emptyTarget = document.body.appendChild(document.createElement('div'));
	let emptyObserved: typeof observed;
	const emptyApp = mount(RecordNavigationHarness, {
		target: emptyTarget,
		props: {
			on_read: (result) => {
				emptyObserved = result;
			}
		}
	});
	try {
		expect(emptyObserved?.values).toEqual({});
		expect(emptyObserved?.on_created).toBeUndefined();
	} finally {
		await unmount(emptyApp);
		emptyTarget.remove();
	}
});

test("a create's prefill survives a reload of its history entry; the next opened record starts clean", () => {
	history.replaceState({}, '', '/?record=contacts/new');
	const party = '0199a000-0000-7000-8000-00000000000a';
	expect(remembered_create('contacts')).toEqual({});
	remember_create('contacts', { party, name: 'Desk' });
	// a reload keeps `history.state`, never the opener's contexts
	expect(remembered_create('contacts')).toEqual({ party, name: 'Desk' });
	expect(remembered_create('parties')).toEqual({});
	open_record('contacts', 'new');
	expect(remembered_create('contacts')).toEqual({});
});

test('open_record encodes approval mode in ?record= and isolates carried contexts by approval id', () => {
	history.replaceState({}, '', '/personal/approvals/completed');
	const key = Symbol('scope');
	open_record('orders', 'o1', { approval: 'req-42', contexts: new Map([[key, 'approvals']]) });
	expect(new URL(location.href).searchParams.getAll('record')).toEqual([
		'orders/o1@approval:req-42'
	]);
	expect(carried_contexts('orders', 'o1')).toBeUndefined();
	expect(carried_contexts('orders', 'o1', 'req-42')?.get(key)).toBe('approvals');
	expect(carried_contexts('orders', 'o1', 'req-42')).toBeUndefined();
});
