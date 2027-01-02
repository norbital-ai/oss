// Who keeps a silent event stream from looking dead (`HostPorts.pings`): the host, and then the release sets no timer for
// it, or, where the host names none, the release itself, every 25 s.
import { describe, expect, it } from '@effect/vitest';
import { Clock, Context, Effect, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import type { HostPorts } from '@norbital-ai/host-api';
import { Pings, sseResponse } from '../src/protocol/sse.ts';

/** A stream that says one thing and then nothing, opened as a host opens one: what it sent in ten minutes, and its timers. */
const silentFor10Minutes = (pings?: HostPorts['pings']) =>
	Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		let timers = 0;
		const counted: Clock.Clock = {
			...clock,
			sleep: (duration) => {
				timers++;
				return clock.sleep(duration);
			}
		};
		const context = Context.make(Clock.Clock, counted);
		const response = HttpServerResponse.toWeb(
			sseResponse(Stream.concat(Stream.make({ t: 'hello' }), Stream.never)),
			{ context: pings === undefined ? context : Context.add(context, Pings, pings) }
		);
		expect(response.headers.get('content-type')).toBe('text/event-stream');
		const reader = response.body?.getReader();
		if (reader === undefined) return yield* Effect.die('an event stream has a body');
		let text = '';
		const decoder = new TextDecoder();
		yield* Effect.promise(async () => {
			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
				text += decoder.decode(chunk.value);
		}).pipe(Effect.forkScoped);
		for (let at = 0; at < 600; at += 25) {
			yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
			yield* TestClock.adjust('25 seconds');
		}
		yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
		yield* Effect.promise(() => reader.cancel());
		return { text, timers };
	}).pipe(Effect.scoped);

const HELLO = 'data: {"t":"hello"}\n\n';
describe('an event stream that is silent for ten minutes', () => {
	it.effect('holds no timer and sends no ping where the host writes them', () =>
		Effect.gen(function* () {
			expect(yield* silentFor10Minutes('host')).toEqual({ text: HELLO, timers: 0 });
		})
	);
	it.effect('is kept alive by the release where the host writes none', () =>
		Effect.gen(function* () {
			const { text, timers } = yield* silentFor10Minutes();
			expect(text).toBe(HELLO + ': ping\n\n'.repeat(24));
			expect(timers).toBe(25);
		})
	);
});
