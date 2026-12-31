import './dom.ts';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import { it as test } from '@effect/vitest';
import { vi } from 'vitest';
import { element } from './elements.ts';
import { scriptedFuselage } from './scripted-fuselage.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./view-harness.svelte');
const { default: Picker } = await import('../src/kinds/picker.svelte');

test('a selected record uses the model CEL label', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, {
		target,
		props: {
			query: () =>
				Effect.succeed({
					companies: { rows: [{ id: 'c1', code: 'C7', name: 'Acme' }], next: null }
				}),
			catalog: {
				companies: {
					label: ['code', 'name'],
					record_label: "record.code + ' · ' + record.name",
					fields: { code: { kind: 'text' }, name: { kind: 'text' } }
				}
			},
			part: 'picker',
			view: Picker,
			props: { of: 'companies', value: 'c1', readonly: true, on_change: () => {} }
		}
	});
	try {
		await vi.waitFor(() => {
			flushSync();
			assert.match(target.textContent ?? '', /C7 · Acme/);
		});
		assert.ok(target.querySelector('[data-ref="one"]'));
		assert.ok(target.querySelector('[data-icon="link"]'));
	} finally {
		await unmount(app);
		target.remove();
	}
});

test('a failed picker read does not claim there are no options', async () => {
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, {
		target,
		props: {
			query: () =>
				Effect.fail(
					Object.assign(new Error('connection lost'), {
						_tag: 'ReadFailed' as const,
						code: 'connection_lost'
					})
				),
			catalog: {
				companies: {
					record_label: 'record.name',
					label: ['name'],
					fields: { name: { kind: 'text' } }
				}
			},
			part: 'picker',
			view: Picker,
			props: { of: 'companies', value: null, on_change: () => {} }
		}
	});
	try {
		flushSync();
		element(target, '[role=combobox]').click();
		await tick();
		await vi.waitFor(() => {
			flushSync();
			assert.match(element(document, '[role=listbox]').textContent ?? '', /Could not load options/);
		});
	} finally {
		await unmount(app);
		target.remove();
	}
});

test('a failed read of the selected record is not shown as not found', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, {
		target,
		props: {
			query: () =>
				Effect.fail(
					Object.assign(new Error('out of memory'), {
						_tag: 'ReadFailed' as const,
						code: 'internal'
					})
				),
			catalog: {
				companies: {
					record_label: 'record.name',
					label: ['name'],
					fields: { name: { kind: 'text' } }
				}
			},
			part: 'picker',
			view: Picker,
			props: { of: 'companies', value: 'c1', readonly: true, on_change: () => {} }
		}
	});
	try {
		await vi.waitFor(() => {
			flushSync();
			assert.match(target.textContent ?? '', /Could not load/);
		});
		assert.doesNotMatch(target.textContent ?? '', /Not found/);
		assert.equal(target.querySelector('[data-ref="one"]'), null);
		assert.ok(target.querySelector('[data-picker-retry]'));
	} finally {
		await unmount(app);
		target.remove();
	}
});

test('readonly picker automatically retries transient selected-record failures', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	let calls = 0;
	const app = mount(Harness, {
		target,
		props: {
			query: () =>
				Effect.suspend(() => {
					calls += 1;
					if (calls < 2) {
						return Effect.fail(
							Object.assign(new Error('transient busy'), {
								_tag: 'ReadFailed' as const,
								code: 'busy'
							})
						);
					}
					return Effect.succeed({
						companies: { rows: [{ id: 'c1', name: 'Acme Co' }], next: null }
					});
				}),
			catalog: {
				companies: {
					record_label: 'record.name',
					label: ['name'],
					fields: { name: { kind: 'text' } }
				}
			},
			part: 'picker',
			view: Picker,
			props: { of: 'companies', value: 'c1', readonly: true, on_change: () => {} }
		}
	});
	try {
		await vi.waitFor(() => {
			flushSync();
			assert.match(target.textContent ?? '', /Acme Co/);
		});
		assert.equal(calls, 2);
		assert.ok(target.querySelector('[data-ref="one"]'));
	} finally {
		await unmount(app);
		target.remove();
	}
});

test('readonly picker renders a relationship icon and opens the target record when clicked', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const before = location.href;
	history.replaceState(null, '', '/');
	const { fuselage, runtime } = await scriptedFuselage({ answer: () => ({}) });
	const app = mount(Harness, {
		target,
		props: {
			fuselage,
			catalog: {
				sys_user: {
					label: ['name'],
					record_label: 'record.name',
					fields: { name: { kind: 'text' } }
				},
				companies: {
					label: ['name'],
					record_label: 'record.name',
					fields: { name: { kind: 'text' } }
				}
			},
			query: () =>
				Effect.succeed({
					sys_user: { rows: [{ id: 'u1', name: 'Ada Tan' }], next: null }
				}),
			part: 'picker',
			view: Picker,
			props: { of: 'sys_user', value: 'u1', readonly: true, on_change: () => {} }
		}
	});
	try {
		await vi.waitFor(() => {
			flushSync();
			assert.ok(target.querySelector('[data-ref="one"]'));
			assert.ok(target.querySelector('[data-icon="user"]'));
			assert.match(target.textContent ?? '', /Ada Tan/);
		});
		assert.equal(target.querySelectorAll('button').length, 1);
		const valueEl = element<HTMLButtonElement>(target, '[data-selector-value][data-ref-open="u1"]');
		assert.ok(!valueEl.className.includes('field-frame'), 'readonly picker has no input frame');
		assert.ok(
			!valueEl.className.includes('border-border-control'),
			'readonly picker has no control border'
		);
		assert.ok(!valueEl.className.includes('bg-surface-input'), 'readonly picker has no input fill');
		valueEl.click();
		assert.equal(new URL(location.href).searchParams.get('record'), 'sys_user/u1');
	} finally {
		history.replaceState(null, '', before);
		await unmount(app);
		await runtime.dispose();
		target.remove();
	}
});

test('a read-only team shows the selected label without a copy action or a search request', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	let reads = 0;
	const app = mount(Harness, {
		target,
		props: {
			catalog: {
				sys_team: {
					label: ['name'],
					record_label: 'record.name',
					fields: { name: { kind: 'text' } }
				}
			},
			query: () => {
				reads++;
				return Effect.succeed({
					sys_team: { rows: [{ id: 't1', name: 'Operations' }], next: null }
				});
			},
			part: 'picker',
			view: Picker,
			props: { of: 'sys_team', value: 't1', readonly: true, on_change: () => {} }
		}
	});
	try {
		await vi.waitFor(() => {
			flushSync();
			assert.match(target.querySelector('[data-selector-value]')?.textContent ?? '', /Operations/);
		});
		assert.equal(target.querySelector('button'), null);
		assert.equal(reads, 1);
	} finally {
		await unmount(app);
		target.remove();
	}
});

test('a picker of approved rows still names a chosen row that waits for approval', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const asked: unknown[] = [];
	const app = mount(Harness, {
		target,
		props: {
			query: ({ companies }) => {
				const as_of =
					typeof companies === 'object' && companies !== null && 'as_of' in companies
						? companies.as_of
						: undefined;
				asked.push(as_of);
				return Effect.succeed({
					companies: {
						rows:
							as_of === 'approved'
								? [{ id: 'c1', name: 'Approved Co' }]
								: [{ id: 'c2', name: 'Waiting Co' }],
						next: null
					}
				});
			},
			catalog: {
				companies: {
					label: ['name'],
					record_label: 'record.name',
					fields: { name: { kind: 'text' } }
				}
			},
			part: 'picker',
			view: Picker,
			props: { of: 'companies', value: 'c2', as_of: 'approved', on_change: () => {} }
		}
	});
	try {
		await vi.waitFor(() => {
			flushSync();
			assert.match(target.textContent ?? '', /Waiting Co/);
		});
		element(target, '[role=combobox]').click();
		await tick();
		await vi.waitFor(() => {
			flushSync();
			const offered = element(document, '[role=listbox]').textContent ?? '';
			assert.match(offered, /Approved Co/);
			assert.doesNotMatch(offered, /Waiting Co/);
		});
		assert.deepEqual(new Set(asked), new Set(['approved', undefined]));
	} finally {
		await unmount(app);
		target.remove();
	}
});

test('a selected record is named as its read named it, not as the browser would from the fields it sees', async () => {
	const target = document.body.appendChild(document.createElement('div'));
	const app = mount(Harness, {
		target,
		props: {
			query: () =>
				Effect.succeed({
					plans: {
						// the reader does not see the title's record: the read alone can tell that from an empty reference
						rows: [{ id: 'p1', title: null, working_title: 'Draft', $label: 'Algebra · 2027' }],
						next: null
					}
				}),
			catalog: {
				plans: {
					label: ['working_title'],
					record_label: 'record.title.name != null ? record.title.name : record.working_title',
					fields: { working_title: { kind: 'text' } }
				}
			},
			part: 'picker',
			view: Picker,
			props: { of: 'plans', value: 'p1', readonly: true, on_change: () => {} }
		}
	});
	try {
		await vi.waitFor(() => {
			flushSync();
			assert.match(target.textContent ?? '', /Algebra · 2027/);
		});
		assert.doesNotMatch(target.textContent ?? '', /Draft/);
	} finally {
		await unmount(app);
		target.remove();
	}
});
