// `is_zone`, the one rule of what a time zone is: a name the runtime's own `Intl` takes, whichever of a zone's names it is.
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer } from 'effect';
import { node_guests } from '@norbital-ai/host-api/node';
import { wasm_guests } from '@norbital-ai/host-api/wasm-guests';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { is_zone } from '../src/index.ts';
import { LIMITS } from '../src/engine/contracts.ts';
import { GuestIsolates } from '../src/engine/ports.ts';
import { nextCronSlot } from '../src/engine/runs/timers.ts';
import { Guest } from '../src/engine/services.ts';
import { guest_layer } from './support/guest-fixture.ts';

/** Zones that were renamed: the name of now, then the one before. The runtime lists one of the two and takes both. */
const RENAMED = [
	['Asia/Kolkata', 'Asia/Calcutta'],
	['Asia/Ho_Chi_Minh', 'Asia/Saigon'],
	['Asia/Kathmandu', 'Asia/Katmandu'],
	['Asia/Yangon', 'Asia/Rangoon'],
	['Europe/Kyiv', 'Europe/Kiev'],
	['America/Argentina/Buenos_Aires', 'America/Buenos_Aires'],
	['America/Nuuk', 'America/Godthab'],
	['Atlantic/Faroe', 'Atlantic/Faeroe'],
	['Pacific/Kanton', 'Pacific/Enderbury']
] as const;

it('takes each of a zone’s names, and a cron falls at the same instant under either', () => {
	for (const names of RENAMED) {
		for (const name of names) expect(is_zone(name), name).toBe(true);
		const [now, before] = names.map((name) =>
			nextCronSlot('0 9 * * *', name, Date.parse('2027-01-01T00:00Z'))
		);
		expect(now, names.join(' and ')).toBe(before);
	}
	expect(nextCronSlot('0 9 * * *', 'Asia/Kolkata', Date.parse('2027-01-01T00:00Z'))).toBe(
		'2027-01-01T03:30:00.000Z'
	);
});
it('takes every zone the runtime lists, and UTC', () => {
	expect([...Intl.supportedValuesOf('timeZone'), 'UTC'].filter((name) => !is_zone(name))).toEqual(
		[]
	);
});
it('refuses what is no zone’s name, an offset included', () => {
	for (const value of [
		'Asia/Nowhere',
		'Asia',
		'Local',
		'GMT+8',
		'UTC+08:00',
		' Asia/Singapore',
		'Asia/Singapore ',
		'',
		// the runtime takes an offset for a zone, but no rule of a zone stands behind it
		'+08:00',
		'-0300',
		8,
		null,
		undefined
	])
		expect(is_zone(value), String(value)).toBe(false);
});

/** A workspace's server code asks the same question in a guest, and the WebAssembly one has no `Intl`. */
it.live.each([
	['node:vm', node_guests(), 'object'],
	['WebAssembly', wasm_guests(), 'undefined']
] as const)('answers alike in a %s guest', ([, isolates, intl]) =>
	Effect.gen(function* () {
		const guest = yield* program(`import { is_zone } from '@norbital-ai/fuselage';
export default { automation: { a: { body: function* () {
	return [typeof Intl, ...['Asia/Kolkata', 'Asia/Calcutta', 'UTC', 'Asia/Nowhere', '+08:00'].map(is_zone)];
} } } };`);
		const context = yield* Layer.build(
			guest_layer(guest, { console: () => {} }, undefined, GuestIsolates.fromAbi(isolates))
		);
		const outcome = yield* Context.get(context, Guest).invoke(
			{
				id: 'zones',
				kind: 'automation',
				target: 'a',
				input: null,
				ctx: {
					actor: { kind: 'system', run: 'zones', by: { platform: 'test' } },
					now: '2027-01-01T00:00:00.000Z',
					today: '2027-01-01',
					tz: 'UTC',
					seed: 'zones'
				},
				budget: { crossings: LIMITS.crossings.sync, readBytes: LIMITS.readBytes }
			},
			{ cross: () => Effect.die(new Error('a zone’s name needs no host')) }
		);
		expect(outcome).toMatchObject({
			kind: 'ok',
			output: [intl, true, true, true, false, false]
		});
	})
);
