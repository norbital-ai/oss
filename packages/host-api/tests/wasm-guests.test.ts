import { createHash } from 'node:crypto';
import { Predicate } from 'effect';
import { describe, expect, it } from 'vitest';
import { PRELUDE } from '../../fuselage/src/engine/guest/prelude.ts';
import { GUEST_CONSOLE } from '../src/node/membrane-budget.kernel.ts';
import { node_guests } from '../src/node/guests.ts';
import { wasm_guests } from '../src/wasm-guests.ts';

const signal = new AbortController().signal;

const decodeOk = (taken: readonly [unknown, unknown, unknown, unknown]): unknown => {
	const final = taken[0];
	if (!Array.isArray(final) || final[0] !== 'ok' || typeof final[1] !== 'string') {
		throw new Error(`expected ok final state, got ${JSON.stringify(final)}`);
	}
	return JSON.parse(final[1]);
};

describe('wasm_guests (QuickJS-NG WebAssembly sandbox)', () => {
	it('runs full PRELUDE start/take/give waves with bidirectional $bin Uint8Array round-trips', async () => {
		let crossedCalls = 0;
		const guests = wasm_guests({
			crossed: (_id, calls) => {
				crossedCalls += calls;
			}
		});
		const source = `
			export default {
				async run(input) {
					const call = globalThis[Symbol.for('norbital.fuselage.call')];
					const full = new Uint8Array([10, 20, 30, 40, 50]);
					const sub = full.subarray(1, 4);
					const empty = new Uint8Array(0);
					const reply = await call('transform', [{ sub, empty, tag: input.tag }]);
					return {
						tag: reply.tag,
						isU8: reply.out instanceof Uint8Array,
						bytes: Array.from(reply.out),
						emptyLen: reply.emptyOut.byteLength
					};
				}
			};
		`;
		const id = await guests.open(
			{ source },
			{ prelude: PRELUDE, seed: 'bin-roundtrip', memory_mib: 32, once: true },
			signal
		);
		try {
			const turn1 = await guests.start(
				id,
				{
					kind: 'tool',
					path: ['run'],
					input: JSON.stringify([{ tag: 'wave-1' }]),
					ctx: '{}',
					invocation: 'inv-bin'
				},
				signal
			);
			expect(turn1.taken[0]).toBeNull();
			expect(turn1.taken[1]).toHaveLength(1);
			expect(turn1.taken[3]).toBe(false);
			expect(crossedCalls).toBe(1);

			const firstCall = turn1.taken[1][0];
			expect(firstCall?.[0]).toBe('transform');
			const callId = firstCall?.[3] ?? 0;

			// Verify guest -> host Uint8Array extraction (sliced subarray + empty buffer)
			const sentBins = turn1.taken[2][0] ?? [];
			expect(sentBins).toHaveLength(2);
			expect(sentBins[0]).toBeInstanceOf(Uint8Array);
			expect(Array.from(sentBins[0] ?? [])).toEqual([20, 30, 40]);
			expect(sentBins[1]).toBeInstanceOf(Uint8Array);
			expect(sentBins[1]?.byteLength).toBe(0);

			// Reply host -> guest with binary attachments via give()
			const reversed = new Uint8Array([...(sentBins[0] ?? [])].reverse());
			const turn2 = await guests.give(
				id,
				{
					ids: [callId],
					texts: [
						JSON.stringify({
							ok: true,
							value: { tag: 'wave-1-ok', out: { $bin: 0 }, emptyOut: { $bin: 1 } }
						})
					],
					bins: [[reversed, new Uint8Array(0)]]
				},
				signal
			);
			expect(decodeOk(turn2.taken)).toEqual({
				tag: 'wave-1-ok',
				isU8: true,
				bytes: [40, 30, 20],
				emptyLen: 0
			});
		} finally {
			await guests.close(id);
		}
	});

	it('produces deterministic crypto.randomUUID() and crypto.getRandomValues() across sessions with identical seed', async () => {
		const guests = wasm_guests();
		const source = `
			export default {
				run() {
					const u1 = crypto.randomUUID();
					const u2 = crypto.randomUUID();
					const bufA = crypto.getRandomValues(new Uint8Array(12));
					const bufB = crypto.getRandomValues(new Uint32Array(4));
					return { u1, u2, bufA: Array.from(bufA), bufB: Array.from(bufB) };
				}
			};
		`;
		const runSeed = async (seed: string) => {
			const id = await guests.open(
				{ source },
				{ prelude: PRELUDE, seed, memory_mib: 32, once: true },
				signal
			);
			try {
				const turn = await guests.start(
					id,
					{ kind: 'tool', path: ['run'], input: '[{}]', ctx: '{}', invocation: 'inv-rng' },
					signal
				);
				return decodeOk(turn.taken);
			} finally {
				await guests.close(id);
			}
		};

		const a = await runSeed('same-seed-42');
		const b = await runSeed('same-seed-42');
		const c = await runSeed('different-seed-99');
		expect(a).toEqual(b);
		expect(a).not.toEqual(c);
	});

	it('supports SHA-256 digest, console capture & caps, ?bytes assets, one-shot secrets, zero-delay timers, and timerDelay refusal', async () => {
		const guests = wasm_guests();
		const assetPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
		const source = `
			const run = async () => {
				// One-shot secrets must be consumed synchronously before the first await
				const firstSecret = globalThis[Symbol.for('norbital.fuselage.secrets')];
				const secondSecret = globalThis[Symbol.for('norbital.fuselage.secrets')];

				const digestInput = new TextEncoder().encode('norbital-wasm');
				const digestBuf = await crypto.subtle.digest('SHA-256', digestInput);
				const digestHex = Array.from(new Uint8Array(digestBuf), (b) => b.toString(16).padStart(2, '0')).join('');

				const assetBytes = globalThis[Symbol.for('norbital.fuselage.asset')]('sha-demo');

				// Virtual zero-delay timer runs via take() drain; positive delay throws timerDelay
				let timerRan = false;
				await new Promise((resolve) => {
					setTimeout(() => { timerRan = true; resolve(undefined); }, 0);
				});

				let timerDelayCode = null;
				try {
					globalThis['setTimeout'](() => {}, 25);
				} catch (err) {
					timerDelayCode = err && err.code ? err.code : String(err);
				}

				// Exceed console line cap to verify host-side accounting & drop count
				for (let i = 0; i < 210; i++) console.log('line-' + i);

				return {
					digestHex,
					asset: Array.from(assetBytes),
					firstSecret,
					secondSecretIsUndefined: secondSecret === undefined,
					timerRan,
					timerDelayCode
				};
			};
			run[Symbol.for('norbital.fuselage.prepare')] = (args) => args;
			export default { run };
		`;

		const id = await guests.open(
			{ source, assets: { 'sha-demo': assetPayload } },
			{ prelude: PRELUDE, seed: 'features', memory_mib: 32, once: true },
			signal
		);
		try {
			let turn = await guests.start(
				id,
				{
					kind: 'tool',
					path: ['run'],
					input: '[{}]',
					ctx: JSON.stringify({ $secrets: { API_TOKEN: 'sec-123' } }),
					invocation: 'inv-feat'
				},
				signal
			);
			// First turn queues setTimeout(0); take() runs it and asks for another take()
			expect(turn.taken[0]).toBeNull();
			expect(turn.taken[3]).toBe(true);

			turn = await guests.take(id, signal);
			const expectedHash = createHash('sha256').update('norbital-wasm').digest('hex');
			expect(decodeOk(turn.taken)).toEqual({
				digestHex: expectedHash,
				asset: [0xde, 0xad, 0xbe, 0xef],
				firstSecret: { API_TOKEN: 'sec-123' },
				secondSecretIsUndefined: true,
				timerRan: true,
				timerDelayCode: 'timerDelay'
			});
			expect(turn.lines.length).toBe(GUEST_CONSOLE.lines);
			expect(turn.dropped).toBe(10);
		} finally {
			await guests.close(id);
		}
	});

	it('aborts infinite loops at cpu_ms with HostFailure("cpu_budget") and meters execution', async () => {
		let meteredNanos = 0n;
		const guests = wasm_guests({
			cpu_ms: 60,
			meter: (_id, nanos) => {
				meteredNanos += nanos;
			}
		});
		const id = await guests.open(
			{ source: `export default { async run() { while (true) {} } };` },
			{ prelude: PRELUDE, seed: 'cpu-bomb', memory_mib: 32, once: true },
			signal
		);
		let caught: unknown;
		try {
			await guests.start(
				id,
				{ kind: 'tool', path: ['run'], input: '[{}]', ctx: '{}', invocation: 'inv-cpu' },
				signal
			);
		} catch (error) {
			caught = error;
		} finally {
			await guests.close(id);
		}
		expect(Predicate.isTagged(caught, 'HostFailure')).toBe(true);
		expect(caught).toMatchObject({ _tag: 'HostFailure', code: 'cpu_budget', phase: 'guest' });
		expect(meteredNanos).toBeGreaterThan(0n);
	});

	it('rejects allocation bombs with HostFailure("memory") without harming subsequent sessions', async () => {
		const guests = wasm_guests({ cpu_ms: 5_000 });
		const bombId = await guests.open(
			{
				source: `export default {
					async run() {
						const slabs = [];
						while (true) slabs.push(new Uint8Array(1024 * 1024));
					}
				};`
			},
			{ prelude: PRELUDE, seed: 'oom-bomb', memory_mib: 8, once: true },
			signal
		);
		let caught: unknown;
		try {
			await guests.start(
				bombId,
				{ kind: 'tool', path: ['run'], input: '[{}]', ctx: '{}', invocation: 'inv-oom' },
				signal
			);
		} catch (error) {
			caught = error;
		} finally {
			await guests.close(bombId);
		}
		expect(Predicate.isTagged(caught, 'HostFailure')).toBe(true);
		expect(caught).toMatchObject({ _tag: 'HostFailure', code: 'memory', phase: 'guest' });

		// A fresh healthy session opened immediately after the OOM succeeds cleanly
		const okId = await guests.open(
			{ source: `export default { run() { return { recovered: 42 }; } };` },
			{ prelude: PRELUDE, seed: 'post-oom', memory_mib: 16, once: true },
			signal
		);
		try {
			const turn = await guests.start(
				okId,
				{ kind: 'tool', path: ['run'], input: '[{}]', ctx: '{}', invocation: 'inv-ok' },
				signal
			);
			expect(decodeOk(turn.taken)).toEqual({ recovered: 42 });
		} finally {
			await guests.close(okId);
		}
	});

	it('rejects aborted AbortSignal calls with HostFailure("interrupted")', async () => {
		const guests = wasm_guests();
		const preAborted = new AbortController();
		preAborted.abort();

		let openCaught: unknown;
		try {
			await guests.open(
				{ source: `export default { run() { return 1; } };` },
				{ prelude: PRELUDE, seed: 'abort-open', memory_mib: 16, once: true },
				preAborted.signal
			);
		} catch (error) {
			openCaught = error;
		}
		expect(openCaught).toMatchObject({ _tag: 'HostFailure', code: 'interrupted', phase: 'guest' });

		// Abort between open() and start()
		const midController = new AbortController();
		const id = await guests.open(
			{ source: `export default { run() { return 1; } };` },
			{ prelude: PRELUDE, seed: 'abort-start', memory_mib: 16, once: true },
			midController.signal
		);
		midController.abort();
		let startCaught: unknown;
		try {
			await guests.start(
				id,
				{ kind: 'tool', path: ['run'], input: '[{}]', ctx: '{}', invocation: 'inv-abort' },
				midController.signal
			);
		} catch (error) {
			startCaught = error;
		} finally {
			await guests.close(id);
		}
		expect(startCaught).toMatchObject({
			_tag: 'HostFailure',
			code: 'interrupted',
			phase: 'guest'
		});
	});

	it('isolates adversarial guests from host globals, dynamic imports, and Uint8Array prototype poisoning', async () => {
		const guests = wasm_guests();
		const source = `
			export default {
				async run() {
					const hostGlobals = {
						bun: typeof Bun,
						process: typeof process,
						fetch: typeof fetch,
						require: typeof require
					};

					let dynamicImportBlocked = false;
					try {
						await Function("return import('node:fs')")();
					} catch {
						dynamicImportBlocked = true;
					}

					// Poison Uint8Array.prototype.byteLength and verify SHA-256 digest still reads true slots
					Object.defineProperty(Uint8Array.prototype, 'byteLength', {
						get() {
							throw new Error('poisoned byteLength');
						},
						configurable: true
					});
					const payload = new Uint8Array([1, 2, 3, 4]);
					const digestBuf = await crypto.subtle.digest('SHA-256', payload);
					const digestLen = new DataView(digestBuf).byteLength;

					return { hostGlobals, dynamicImportBlocked, digestLen };
				}
			};
		`;
		const id = await guests.open(
			{ source },
			{ prelude: PRELUDE, seed: 'adversarial', memory_mib: 32, once: true },
			signal
		);
		try {
			const turn = await guests.start(
				id,
				{ kind: 'tool', path: ['run'], input: '[{}]', ctx: '{}', invocation: 'inv-adv' },
				signal
			);
			expect(decodeOk(turn.taken)).toEqual({
				hostGlobals: {
					bun: 'undefined',
					process: 'undefined',
					fetch: 'undefined',
					require: 'undefined'
				},
				dynamicImportBlocked: true,
				digestLen: 32
			});
		} finally {
			await guests.close(id);
		}
	});

	it('disposes all handles cleanly across 50 consecutive sessions with bounded heap and routes node_guests(once: true)', async () => {
		const guests = wasm_guests();
		const startHeap = process.memoryUsage().heapUsed;
		const source = `
			export default {
				run(input) {
					const arr = new Uint8Array(64);
					crypto.getRandomValues(arr);
					console.log('session-' + input.n);
					return { n: input.n, sum: arr.reduce((a, b) => a + b, 0) };
				}
			};
		`;
		for (let i = 0; i < 50; i++) {
			const id = await guests.open(
				{ source },
				{ prelude: PRELUDE, seed: `stress-${i}`, memory_mib: 16, once: true },
				signal
			);
			try {
				const turn = await guests.start(
					id,
					{
						kind: 'tool',
						path: ['run'],
						input: JSON.stringify([{ n: i }]),
						ctx: '{}',
						invocation: `inv-${i}`
					},
					signal
				);
				expect(decodeOk(turn.taken)).toMatchObject({ n: i });
				expect(turn.lines).toEqual([['log', `session-${i}`]]);
			} finally {
				await guests.close(id);
			}
		}
		const heapDeltaMiB = (process.memoryUsage().heapUsed - startHeap) / (1024 * 1024);
		expect(heapDeltaMiB).toBeLessThan(64);

		// Verify node_guests routes `once: true` to WASM by default (enforcing `memory`!)
		const routed = node_guests({ cpu_ms: 5_000 });
		const routedId = await routed.open(
			{
				source: `export default {
					async run() {
						const slabs = [];
						while (true) slabs.push(new Uint8Array(1024 * 1024));
					}
				};`
			},
			{ prelude: PRELUDE, seed: 'node-once-oom', memory_mib: 8, once: true },
			signal
		);
		let routedCaught: unknown;
		try {
			await routed.start(
				routedId,
				{ kind: 'tool', path: ['run'], input: '[{}]', ctx: '{}', invocation: 'inv-routed' },
				signal
			);
		} catch (error) {
			routedCaught = error;
		} finally {
			await routed.close(routedId);
		}
		expect(routedCaught).toMatchObject({ _tag: 'HostFailure', code: 'memory', phase: 'guest' });
	});
});
