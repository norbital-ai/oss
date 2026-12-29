/// <reference types="node" />
import { describe, expect, it } from '@effect/vitest';
import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { type LogEvent, Port } from '@norbital-ai/host-api';
import { LIMITS, type Invocation } from '../src/engine/contracts.ts';
import { madeBy } from '../src/engine/log.ts';
import { TelemetryLive } from '../src/engine/guest/telemetry.ts';
import { Logs } from '../src/engine/ports.ts';
import { Guest, Telemetry, type Bridge, type InvocationEvents } from '../src/engine/services.ts';
import { program } from '../../fuselage-cli/src/test/guest.ts';
import { guest_layer } from './support/guest-fixture.ts';

const invocation: Invocation = {
	id: 'run-1',
	kind: 'automation',
	target: 'a',
	input: null,
	ctx: {
		actor: { kind: 'system', run: 'run-1', by: { automation: 'a' } },
		now: '2026-01-01T00:00:00.000Z',
		today: '2026-01-01',
		tz: 'UTC',
		seed: 's'
	},
	budget: {
		crossings: LIMITS.crossings.automation,
		readBytes: LIMITS.readBytes
	}
};
const threeCalls = program(
	'export default { automation: { a: { body: function* (_, ctx) { for (let i = 0; i < 3; i++) yield* ctx.ai.sys_2.infer({ mode: "single", prompt: "p" + i }); return "done"; } } } };'
);
/** The host's runtime log as a test holds it: every event written, in order, and the telemetry that writes it. */
const eventLog = Effect.gen(function* () {
	const written: LogEvent[] = [];
	const context = yield* Layer.build(
		TelemetryLive.pipe(
			Layer.provide(
				Logs.fromAbi({ write: (event) => void written.push(event), query: async () => [] })
			)
		)
	);
	return { written, open: Context.get(context, Telemetry).open };
});
const run = (events: InvocationEvents, bridge: Bridge) =>
	Effect.gen(function* () {
		const context = yield* Layer.build(
			guest_layer(yield* threeCalls, { console: () => {} }, () => events)
		);
		return yield* Context.get(context, Guest).invoke(invocation, bridge);
	});

describe('next guest telemetry', () => {
	it.live("writes each of a long invocation's events to the host's log as it happens", () =>
		Effect.gen(function* () {
			const log = yield* eventLog,
				events = log.open('run-1:1', invocation.ctx);
			const seen: number[] = [];
			let call = 0;
			const bridge: Bridge = {
				cross: (calls) =>
					Effect.gen(function* () {
						seen.push(log.written.length);
						if (call++ === 0)
							for (let i = 0; i < 250; i++) yield* events.emit('info', 'model.call', { step: i });
						return calls.map(() => ({ ok: true as const, value: 'answer' }));
					})
			};
			expect(yield* run(events, bridge)).toMatchObject({ kind: 'ok', output: 'done' });
			expect(seen).toEqual([0, 250, 250]);
			yield* events.emit('warn', 'act.refused', { message: 'no leave left' });
			expect(log.written).toHaveLength(251);
			expect(log.written[0]).toMatchObject({
				severity: 'info',
				event: 'model.call',
				invocation: 'run-1:1',
				conversation: null,
				turn: null,
				attributes: { step: 0 }
			});
			expect(log.written.at(-1)).toMatchObject({
				severity: 'warn',
				event: 'act.refused',
				attributes: { message: 'no leave left' }
			});
		})
	);

	it.live("writes tenant console lines to the run's log, bounded per invocation and per line", () =>
		Effect.gen(function* () {
			const log = yield* eventLog;
			const body =
				'() => { console.error("x".repeat(3000)); for (let i = 0; i < 250; i++) console.log("line", i); return "done"; }';
			const guest = yield* Layer.build(
				guest_layer(
					{ source: `export default { automation: { a: { body: ${body} } } };\n` },
					{},
					log.open
				)
			);
			expect(
				yield* Context.get(guest, Guest)
					.invoke(
						{ ...invocation, id: 'run-1:1' },
						{
							cross: (calls) =>
								Effect.succeed(calls.map(() => ({ ok: true as const, value: null })))
						}
					)
					.pipe(madeBy({ by: 'automation', automation: 'a', run: 'run-1', person: 'u1' }))
			).toMatchObject({ kind: 'ok', output: 'done' });
			const lines = log.written.filter((r) => r.event === 'console');
			expect(lines).toHaveLength(200);
			expect(lines[0]).toMatchObject({
				severity: 'error',
				invocation: 'run-1:1',
				run: 'run-1',
				attributes: { by: 'automation', automation: 'a', person: 'u1', level: 'error' }
			});
			expect(JSON.stringify(lines[0]?.attributes).length).toBeLessThan(2200);
			expect(lines[1]).toMatchObject({ severity: 'info', attributes: { line: 'line 0' } });
			expect(log.written.filter((r) => r.event === 'console.dropped')).toHaveLength(1);
			expect(log.written).toHaveLength(201);
		})
	);
});
