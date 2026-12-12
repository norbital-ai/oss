// Built-in custom fields (money, file, point, phone) and a workspace's custom field go through one registry and one
// renderer contract: the stored kinds render through their built-in by default, `{ kind: 'custom', of }` resolves either
// by name, and a host's entry of the same name wins.
import './dom.ts';
import './resolve.ts';
import assert from 'node:assert/strict';
import { it as test, afterEach } from '@effect/vitest';
import type { KindsHost } from '../src/kinds/context.ts';
import type { PackagingPart } from './packaging-harness.svelte';
import { viewFixture } from './view-fixture.ts';
const { flushSync, mount, tick, unmount } = await import('svelte');
const { default: Harness } = await import('./packaging-harness.svelte');
const { default: Renderer } = await import('./packaging-renderer.svelte');
const k = await import('../src/kinds/kind.ts');
const phone = await import('../src/kinds/phone.ts');

const JOB = {
	id: 'j1',
	revision: 1,
	title: 'Paint',
	fee: '1234.5',
	mobile: '+6591234567'
};
const catalog: NonNullable<KindsHost['catalog']> = {
	jobs: {
		record_label: 'record.title',
		label: ['title'],
		fields: {
			title: { kind: 'text' },
			fee: { kind: 'money', currency: 'SGD' },
			mobile: { kind: 'text', format: 'phone', optional: true }
		},
		update: { columns: ['title', 'fee', 'mobile'] }
	}
};
const mounted: (() => Promise<void>)[] = [];
afterEach(async () => {
	while (mounted.length > 0) await mounted.pop()?.();
});
async function show(props: PackagingPart & { customFields?: KindsHost['custom_fields'] }) {
	const client = await viewFixture({
		read: () => ({ rows: [JOB], next: null }),
		get: () => JOB,
		aggregate: () => ({ count: 1 })
	});
	const target = document.createElement('div');
	document.body.append(target);
	const app = mount(Harness, { target, props: { fuselage: client.fuselage, catalog, ...props } });
	mounted.push(async () => {
		await unmount(app);
		target.remove();
	});
	flushSync();
	for (let i = 0; i < 5; i++) {
		await tick();
		await new Promise((r) => setTimeout(r, 0));
	}
	return target;
}

test('a stored kind names its built-in; a custom reference names a built-in or a workspace field alike', () => {
	assert.equal(k.field_name({ kind: 'money' }), 'money');
	assert.equal(k.field_name({ kind: 'file', accept: ['*/*'], max: '1MiB' }), 'file');
	assert.equal(k.field_name({ kind: 'point' }), 'point');
	assert.equal(k.field_name({ kind: 'text', format: 'phone' }), 'phone');
	assert.equal(k.field_name({ kind: 'text', format: 'phone', many: true }), undefined);
	assert.equal(k.field_name({ kind: 'text' }), undefined);
	assert.equal(k.field_name({ kind: 'custom', of: 'phone' }), 'phone');
	assert.equal(k.field_name({ kind: 'custom', of: 'bank_account' }), 'bank_account');
});

test('phone numbers are stored E.164 and read grouped with their calling code', () => {
	assert.equal(phone.toE164('9123 4567', 'SG'), '+6591234567');
	assert.equal(phone.toE164('012-345 6789', 'MY'), '+60123456789');
	assert.equal(phone.toE164('+44 20 7946 0958', 'SG'), '+442079460958');
	assert.equal(phone.toE164('12', 'SG'), null);
	assert.deepEqual(phone.splitPhone('+6591234567'), {
		code: '65',
		region: 'SG',
		national: '91234567'
	});
	assert.equal(phone.splitPhone('+14165550123', 'CA')?.region, 'CA');
	assert.equal(phone.formatPhone('+6591234567'), '+65 9123 4567');
	assert.equal(phone.formatPhone('+12025550123'), '+1 202 555 0123');
	assert.equal(phone.formatPhone('9123 4567'), '9123 4567');
	assert.equal(phone.regionOf('en-SG'), 'SG');
});

test('a sender or recipient handle reads per transport: a WhatsApp number JID as its phone, the rest as given', () => {
	assert.equal(phone.format_handle('whatsapp', '6591234567@s.whatsapp.net'), '+65 9123 4567');
	assert.equal(phone.format_handle('whatsapp', '6591234567:14@s.whatsapp.net'), '+65 9123 4567');
	assert.equal(phone.format_handle(null, '6591234567@s.whatsapp.net'), '+65 9123 4567');
	assert.equal(phone.format_handle('whatsapp', '6591234567'), '+65 9123 4567');
	assert.equal(phone.format_handle(null, 'whatsapp:+6591234567'), '+65 9123 4567');
	assert.equal(phone.format_handle('whatsapp', '8881234567@s.whatsapp.net'), '+8881234567');
	assert.equal(
		phone.format_handle('whatsapp', '120363041234567890@g.us'),
		'120363041234567890@g.us'
	);
	assert.equal(phone.format_handle('whatsapp', '123456789012345@lid'), '123456789012345@lid');
	assert.equal(phone.format_handle('whatsapp', '6591234567@s.whatsapp.net', 'Wei Jie'), 'Wei Jie');
	assert.equal(
		phone.format_handle('email', 'hello@riverstone.example.test'),
		'hello@riverstone.example.test'
	);
	assert.equal(phone.format_handle('telegram', '123456789'), '123456789');
	assert.equal(phone.format_handle('telegram', '123456789', 'Ana'), 'Ana');
	assert.equal(phone.format_handle('slack', 'U0123ABCD', ' '), 'U0123ABCD');
});

test('a workspace custom field renders through its renderer, and a host entry of a built-in name wins', async () => {
	const customFields: NonNullable<KindsHost['custom_fields']> = {
		sign: { shape: { kind: 'text' }, renderer: async () => ({ default: Renderer }) },
		phone: {
			shape: { kind: 'text', format: 'phone' },
			renderer: async () => ({ default: Renderer })
		}
	};
	const own = await show({
		part: 'show',
		customFields,
		props: { kind: { kind: 'custom', of: 'sign' }, value: 'A. Tan' }
	});
	assert.equal(own.querySelector('[data-renderer=show]')?.textContent, 'A. Tan');
	const over = await show({
		part: 'show',
		customFields,
		props: { kind: { kind: 'text', format: 'phone' }, value: '+6591234567' }
	});
	assert.equal(over.querySelector('[data-renderer=show]')?.textContent, '+6591234567');
});

test('a form edits built-ins with their own editors: money with its currency affix, phone with a calling code', async () => {
	const t = await show({ part: 'form', props: { of: 'jobs', id: 'j1', record: JOB } });
	const fee = t.querySelector('[data-field=fee]');
	assert.ok(fee?.querySelector('input[inputmode=decimal]'));
	assert.ok(fee?.textContent?.includes('SGD'));
	const mobile = t.querySelector('[data-field=mobile]');
	assert.ok(mobile);
	assert.ok(mobile.classList.contains('col-span-full'));
	const frame = mobile.querySelector('[data-phone-input][data-slot="input-group"]');
	const input = frame?.querySelector<HTMLInputElement>('input[type=tel]');
	assert.ok(input);
	assert.equal(input.value, '9123 4567');
	assert.equal(input.placeholder, 'Phone number');
	assert.ok(frame?.querySelector('[aria-label="Country code +65"]'));
	input.value = '+86 138 0013 8000';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	input.dispatchEvent(new Event('blur'));
	await tick();
	assert.equal(input.value, '138 0013 8000');
	assert.ok(frame?.querySelector('[aria-label="Country code +86"]'));
	input.value = '12';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	input.dispatchEvent(new Event('blur'));
	await tick();
	assert.equal(frame?.getAttribute('data-invalid'), 'true');
});

test('readonly Show renders nested native decimals as copyable values without inputs', async () => {
	const target = await show({
		part: 'show',
		props: {
			kind: {
				kind: 'object',
				fields: {
					amount: { kind: 'decimal', scale: 2 },
					nested: { kind: 'decimal', scale: 2, many: true }
				}
			},
			value: { amount: '12345678901234567.89', nested: ['2.50'] },
			readonly: true
		}
	});
	assert.match(target.textContent ?? '', /12,345,678,901,234,567\.89/);
	assert.match(target.textContent ?? '', /2\.5/);
	assert.equal(target.querySelector('input,textarea,[contenteditable=true]'), null);
});
