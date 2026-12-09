import { Effect } from 'effect';
import { expect, it } from '@effect/vitest';
import { create_fuselage } from '../src/page/fuselage.ts';
const capabilities = {
	model: 'jobs',
	id: 'j1',
	revision: 3,
	fields: {
		title: { writable: false, proposal: false, reasons: ['sync_owned'] },
		note: { writable: true, proposal: false, reasons: [] }
	},
	update: { allowed: true, proposal: false, reasons: [] },
	delete: { allowed: false, proposal: false, reasons: ['no_grant'] },
	moves: {},
	proposal_moves: {}
};
it.effect('loads and validates the native current-row capability projection', () =>
	Effect.gen(function* () {
		let request: { url: string; credentials: unknown } | undefined;
		const fetch: typeof globalThis.fetch = async (url, init) => {
			request = {
				url: new URL(String(url)).pathname + new URL(String(url)).search,
				credentials: init?.credentials
			};
			return Response.json({
				value: [{ ...capabilities, credential: 'must never leave the codec' }, null]
			});
		};
		const fuselage = yield* create_fuselage({
			operation_outputs: { automations: {} },
			actor: null,
			policies: [],
			locale: 'en',
			base: 'https://workspace.test',
			fetch
		});
		expect(yield* fuselage.record_capabilities('jobs', ['j1', 'j2'])).toEqual([capabilities, null]);
		expect(request).toEqual({
			url: '/__fuselage/record-capabilities?model=jobs&id=j1&id=j2',
			credentials: 'same-origin'
		});
		yield* fuselage.record_capabilities('jobs', ['j1', 'j2'], {
			model: 'orders',
			id: 'o1',
			relation: 'lines',
			revision: 4
		});
		expect(request).toEqual({
			url: '/__fuselage/record-capabilities?model=jobs&id=j1&id=j2&parent_model=orders&parent_id=o1&relation=lines&parent_revision=4',
			credentials: 'same-origin'
		});
	})
);
it.effect('an unreadable record is null; malformed, misaligned and refused capabilities fail', () =>
	Effect.gen(function* () {
		let response = Response.json({ value: [null] });
		const fetch: typeof globalThis.fetch = async () => response;
		const fuselage = yield* create_fuselage({
			operation_outputs: { automations: {} },
			actor: null,
			policies: [],
			locale: 'en',
			base: 'https://workspace.test',
			fetch
		});
		expect(yield* fuselage.record_capabilities('jobs', ['j1'])).toEqual([null]);
		response = Response.json({
			value: [{ ...capabilities, fields: { title: { writable: true, reasons: ['invented'] } } }]
		});
		expect(yield* Effect.flip(fuselage.record_capabilities('jobs', ['j1']))).toMatchObject({
			_tag: 'ProtocolFailed'
		});
		response = Response.json({ value: [{ ...capabilities, revision: 3.5 }] });
		expect(yield* Effect.flip(fuselage.record_capabilities('jobs', ['j1']))).toMatchObject({
			_tag: 'ProtocolFailed'
		});
		response = Response.json({ value: [capabilities] });
		expect(yield* Effect.flip(fuselage.record_capabilities('jobs', ['j1', 'j2']))).toMatchObject({
			_tag: 'ProtocolFailed'
		});
		response = Response.json(
			{ error: { code: 'not_found', message: 'Not found or no access.' } },
			{ status: 404 }
		);
		expect((yield* Effect.flip(fuselage.record_capabilities('jobs', ['j1']))).message).toBe(
			'Not found or no access.'
		);
		response = Response.json({}, { status: 503 });
		expect((yield* Effect.flip(fuselage.record_capabilities('jobs', ['j1']))).message).toBe(
			'Record permissions could not be loaded.'
		);
	})
);
