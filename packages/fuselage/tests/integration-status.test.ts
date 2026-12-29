// An integration instance's status: the host's answer decoded at the trust boundary and the state wording every
// provider's frame shares. The pairing itself is the host's; what is testable here is that the shell cannot be misled
// by a malformed answer and never words a retry as a failure.
import { required } from './support/required.ts';
import { describe, expect, it } from '@effect/vitest';
import type { InstanceStatus, LinkStatus } from '@norbital-ai/host-api';
import { decode_status, local_text } from '../src/protocol/instance-status.ts';
import { statusLabel, driverLabel } from '../src/shell/integration/setup.ts';

const t = (k: string) => k;
const status = (
	over: (LinkStatus & { readonly stored?: boolean }) | { readonly stored?: boolean } = {}
): InstanceStatus => ({
	instance: 'c',
	integration: 'whatsapp',
	driver: 'whatsapp',
	stored: false,
	...('state' in over ? over : { state: 'unpaired' as const, ...over })
});

describe('a host answer, decoded', () => {
	it('keeps what the provider published and names the instance it is', () => {
		const c = decode_status({
			instance: 'field_ops_whatsapp',
			integration: 'whatsapp',
			driver: 'whatsapp',
			state: 'pairing',
			stored: true,
			pairing: { kind: 'qr', value: '2@abc,DEF+ghi==', expires_at: '2026-09-29T12:00:00.000Z' }
		});
		expect(c).toMatchObject({
			instance: 'field_ops_whatsapp',
			integration: 'whatsapp',
			driver: 'whatsapp',
			state: 'pairing',
			stored: true,
			pairing: { kind: 'qr', value: '2@abc,DEF+ghi==', expires_at: '2026-09-29T12:00:00.000Z' }
		});
		const connected = decode_status({
			instance: 'field_ops_whatsapp',
			integration: 'whatsapp',
			driver: 'whatsapp',
			state: 'connected',
			stored: true,
			account: '+65 9123'
		});
		expect(connected).toMatchObject({
			instance: 'field_ops_whatsapp',
			state: 'connected',
			account: '+65 9123'
		});
	});

	it('refuses an answer it cannot read, rather than inventing a state', () => {
		// an unknown state, a non-object, no instance, a driver that is no name, a pairing of a shape no provider publishes
		expect(
			decode_status({ instance: 'c', driver: 'whatsapp', state: 'definitely-connected' })
		).toBeNull();
		expect(decode_status('connected')).toBeNull();
		expect(decode_status({ driver: 'whatsapp', state: 'connected' })).toBeNull();
		expect(decode_status({ instance: 'c', driver: 7, state: 'connected' })).toBeNull();
		expect(
			decode_status({
				instance: 'c',
				driver: 'whatsapp',
				state: 'pairing',
				pairing: { kind: 'telepathy', value: 'x' }
			})?.pairing
		).toBeNull();
		expect(decode_status({})).toBeNull();
	});

	it('defaults `stored` to false, so an answer that omits it never reads as paired', () => {
		expect(decode_status({ instance: 'c', driver: 'telegram', state: 'connected' })?.stored).toBe(
			false
		);
	});

	it('decodes localized setup text and picks it by locale, English when a locale has none', () => {
		const c = required(
			decode_status({
				instance: 'a',
				driver: 'whatsapp',
				state: 'unpaired',
				providers: [
					{
						id: 'p',
						label: { en: 'Official', zh: '官方' },
						name: 'Provider',
						description: { en: 'Sync messages', zh: '同步消息' },
						icon: 'lucide:mail',
						setup: {
							kind: 'form',
							steps: [{ text: { en: 'Paste it' } }, { text: 7 }],
							fields: [{ name: 'k', label: { en: 'Key', zh: '密钥' }, hint: 'plain' }]
						}
					}
				],
				test: { to: { name: 'to', label: 'To' } }
			})
		);
		const p = required(required(c.providers)[0]);
		expect(p).toMatchObject({
			name: 'Provider',
			description: { en: 'Sync messages', zh: '同步消息' },
			icon: 'lucide:mail'
		});
		expect(local_text(p.label, 'zh-CN')).toBe('官方');
		expect(local_text(required(p.setup.steps[0]).text, 'zh')).toBe('Paste it');
		expect(p.setup.steps).toHaveLength(1);
		expect(local_text(required(required(p.setup.fields)[0]).label, 'en')).toBe('Key');
		expect(c.test).toEqual({ to: { name: 'to', label: 'To' } });
	});
});

describe('how a state reads', () => {
	it('presents an automatic retry as progress, not a failure', () => {
		expect(statusLabel(status({ state: 'reconnecting', stored: true }), t)).toBe('Reconnecting');
		expect(statusLabel(status({ state: 'connecting', stored: true }), t)).toBe('Connecting');
	});

	it('reserves the alarm for the one terminal state', () => {
		expect(statusLabel(status({ state: 'error', error: 'Logged out' }), t)).toBe('Needs attention');
	});

	it('distinguishes "never paired" from "paired but not open", and says who it is connected as', () => {
		expect(statusLabel(null, t)).toBe('Asking the host…');
		expect(statusLabel(status({}), t)).toBe('Not paired');
		expect(statusLabel(status({ stored: true }), t)).toBe('Paired, not connected');
		expect(statusLabel(status({ state: 'connected', stored: true, account: '+65abc' }), t)).toBe(
			'Connected as +65abc'
		);
	});
});

describe('an instance and its driver, named', () => {
	it('names driver kinds independently of the provider chosen for an account', () => {
		expect(driverLabel('whatsapp')).toBe('WhatsApp');
		expect(driverLabel('http')).toBe('HTTP');
		expect(driverLabel('sqlserver')).toBe('SQL Server');
		expect(driverLabel('calendar')).toBe('Calendar');
	});
});
