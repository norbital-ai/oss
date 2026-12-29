import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
	compile_module_script,
	compile_prelude_script,
	console_hook,
	create_guest_realm,
	digest_hook,
	is_guest_timeout,
	random_stream,
	type GuestSaid
} from '../src/node/guest-hooks.ts';
import { node_guests } from '../src/node/guests.ts';

/**
 * Minimal prelude that exposes the four host bridges (`$0`..`$3`) to the guest module under test
 * and returns the module's `run()` JSON result through `take()`.
 */
const HARNESS_PRELUDE = `
	let final = null;
	globalThis.__bridges = [$0, $1, $2, $3];
	return {
		start() {
			const out = globalThis.__fuselageGuest.run();
			final = ['ok', JSON.stringify(out)];
		},
		take() {
			return [final, [], [], false];
		},
		give() {}
	};
`;

const runGuest = async (source: string, assets?: Readonly<Record<string, Uint8Array>>) => {
	const guests = node_guests();
	const controller = new AbortController();
	const id = await guests.open(
		assets === undefined ? { source } : { source, assets },
		{ prelude: HARNESS_PRELUDE, seed: 'hardening-seed', memory_mib: 32 },
		controller.signal
	);
	try {
		return await guests.start(
			id,
			{ kind: 'test', path: ['run'], input: '{}', ctx: '{}', invocation: 'inv-1' },
			controller.signal
		);
	} finally {
		await guests.close(id);
	}
};

describe('node_guests vm membrane hardening', () => {
	it('blocks host Function escape via bridge.constructor.constructor, return values, thrown errors, and turn trampoline', async () => {
		const payload = new Uint8Array([10, 20, 30, 40]);
		const source = `
			const probe = (fn) => {
				try {
					const leaked = fn();
					return leaked !== undefined ? 'ESCAPED:' + typeof leaked : 'undefined';
				} catch (err) {
					return 'BLOCKED:' + (err instanceof Error ? err.name : typeof err);
				}
			};

			export function run() {
				const [$0, $1, $2, $3] = globalThis.__bridges;
				const results = {};

				// 1. Direct host Function constructor probes on all 4 bridge functions
				results.sayCtor = probe(() => $0.constructor.constructor('return process')());
				results.randomCtor = probe(() => $1.constructor.constructor('return process')());
				results.digestCtor = probe(() => $2.constructor.constructor('return process')());
				results.assetCtor = probe(() => $3.constructor.constructor('return process')());
				results.protoCtor = probe(() => Object.getPrototypeOf($1).constructor('return process')());

				// 2. Return value & ArrayBuffer prototype probes
				const rand = $1(16);
				const hashed = $2('SHA-256', new Uint8Array([10, 20, 30, 40]));
				const asset = $3('asset-1');
				results.randInstanceof = rand instanceof Uint8Array;
				results.hashInstanceof = hashed instanceof Uint8Array;
				results.assetInstanceof = asset instanceof Uint8Array;
				results.randCtor = probe(() => rand.constructor.constructor('return process')());
				results.randBufCtor = probe(() => rand.buffer.constructor.constructor('return process')());
				results.hashBufCtor = probe(() => hashed.buffer.constructor.constructor('return process')());
				results.assetBufCtor = probe(() => asset.buffer.constructor.constructor('return process')());

				// 3. Thrown error prototype probes across host hook failures
				results.randomErrCtor = probe(() => {
					try {
						$1(-1);
					} catch (e) {
						if (!(e instanceof Error)) return 'HOST_ERROR_PROTO';
						return e.constructor.constructor('return process')();
					}
				});
				results.digestAlgoErrCtor = probe(() => {
					try {
						$2('MD5', new Uint8Array([1]));
					} catch (e) {
						if (!(e instanceof Error)) return 'HOST_ERROR_PROTO';
						return Object.getPrototypeOf(e).constructor.constructor('return process')();
					}
				});
				results.digestBadArgErrCtor = probe(() => {
					try {
						$2({ toString() { return 'SHA-256'; } }, new Proxy(new Uint8Array([1]), {}));
					} catch (e) {
						if (!(e instanceof Error)) return 'HOST_ERROR_PROTO';
						return e.constructor.constructor('return process')();
					}
				});

				// 4. Turn trampoline and globalThis probes
				results.turnCtor = probe(() =>
					globalThis[Symbol.for('norbital.fuselage.turn')].constructor.constructor('return process')()
				);
				results.turnStringAbsent = !Object.getOwnPropertyNames(globalThis).includes('__norbital_fuselage_turn__');
				results.globalCtor = probe(() => globalThis.constructor.constructor('return process')());

				// 5. Prototype iterator tampering still allows legitimate bridge calls safely
				Array.prototype[Symbol.iterator] = function () {
					throw new Error('tampered iterator');
				};
				$0('info', 'hardened-log');
				results.hashHex = Array.from(hashed, (b) => b.toString(16).padStart(2, '0')).join('');
				results.assetBytes = Array.from(asset);
				return results;
			}
		`;

		const turn = await runGuest(source, { 'asset-1': payload });
		expect(turn.taken[0]?.[0]).toBe('ok');
		const parsed = JSON.parse(turn.taken[0]?.[1] ?? '{}');

		for (const key of [
			'sayCtor',
			'randomCtor',
			'digestCtor',
			'assetCtor',
			'protoCtor',
			'randCtor',
			'randBufCtor',
			'hashBufCtor',
			'assetBufCtor',
			'randomErrCtor',
			'digestAlgoErrCtor',
			'digestBadArgErrCtor',
			'turnCtor',
			'globalCtor'
		]) {
			expect(parsed[key]).toBe('BLOCKED:ReferenceError');
		}
		expect(parsed.randInstanceof).toBe(true);
		expect(parsed.hashInstanceof).toBe(true);
		expect(parsed.assetInstanceof).toBe(true);
		expect(parsed.turnStringAbsent).toBe(true);
		expect(parsed.hashHex).toBe(createHash('sha256').update(payload).digest('hex'));
		expect(parsed.assetBytes).toEqual([10, 20, 30, 40]);
		expect(turn.lines).toEqual([['info', 'hardened-log']]);
	});

	it('rejects static and indirect dynamic import() without leaking host Error or Function constructors', async () => {
		const guests = node_guests();
		const controller = new AbortController();
		// 1. Static ImportExpression rejected at compile time by module_script
		await expect(
			guests.open(
				{ source: `export async function run() { return await import('node:fs'); }` },
				{ prelude: HARNESS_PRELUDE, seed: 's1', memory_mib: 32 },
				controller.signal
			)
		).rejects.toThrow(/dynamic import/);

		// 2. Indirect Function("return import(...)")() rejected with guest-realm TypeError (zero host Function leak)
		const asyncPrelude = `
			let final = null;
			return {
				start() {
					Promise.resolve().then(() => globalThis.__fuselageGuest.run()).then(
						(v) => { final = ['ok', JSON.stringify(v)]; },
						(e) => { final = ['error', e?.name ?? 'Error', String(e?.message ?? e), '']; }
					);
				},
				take() { return [final, [], [], false]; },
				give() {}
			};
		`;
		const id = await guests.open(
			{
				source: `export async function run() {
					try {
						await Function("return import('node:fs')")();
						return { escaped: true };
					} catch (e) {
						let hostAccess = 'BLOCKED';
						try {
							const p = e.constructor.constructor('return process')();
							hostAccess = p !== undefined ? 'ESCAPED' : 'undefined';
						} catch (inner) {
							hostAccess = 'BLOCKED:' + (inner instanceof Error ? inner.name : typeof inner);
						}
						return {
							instanceofGuestError: e instanceof Error,
							name: e.name,
							hostAccess
						};
					}
				}`
			},
			{ prelude: asyncPrelude, seed: 's2', memory_mib: 32 },
			controller.signal
		);
		try {
			const turn = await guests.start(
				id,
				{ kind: 'test', path: ['run'], input: '{}', ctx: '{}', invocation: 'inv-2' },
				controller.signal
			);
			expect(turn.taken[0]?.[0]).toBe('ok');
			expect(JSON.parse(turn.taken[0]?.[1] ?? '{}')).toEqual({
				instanceofGuestError: true,
				name: 'TypeError',
				hostAccess: 'BLOCKED:ReferenceError'
			});
		} finally {
			await guests.close(id);
		}
	});

	it('blocks digest byteLength TOCTOU getters and isolates give() $bin Uint8Arrays into guest realm', async () => {
		const givePrelude = `
			let final = null;
			let pending = null;
			globalThis.__bridges = [$0, $1, $2, $3];
			return {
				start() {
					pending = true;
				},
				take() {
					if (pending) {
						pending = false;
						return [null, [['get', '[]', 'site', 1]], [[]], false];
					}
					return [final, [], [], false];
				},
				give(ids, texts, bins) {
					const out = globalThis.__fuselageGuest.check(ids, texts, bins);
					final = ['ok', JSON.stringify(out)];
				}
			};
		`;
		const guests = node_guests();
		const controller = new AbortController();
		const id = await guests.open(
			{
				source: `export function check(ids, texts, bins) {
					const [$0, $1, $2] = globalThis.__bridges;
					const bin = bins[0][0];
					let binHostAccess = 'BLOCKED';
					try {
						const p = bin.constructor.constructor('return process')();
						binHostAccess = p !== undefined ? 'ESCAPED' : 'undefined';
					} catch (e) {
						binHostAccess = 'BLOCKED:' + (e instanceof Error ? e.name : typeof e);
					}
					// TOCTOU byteLength getter on Uint8Array must not bypass digest bounds or crash
					const spoof = new Uint8Array([1, 2, 3, 4]);
					let reads = 0;
					Object.defineProperty(spoof, 'byteLength', {
						get() { return ++reads === 1 ? 1 : 999_999_999; }
					});
					const digested = $2('SHA-256', spoof);
					return {
						idsIsGuestArray: ids instanceof Array,
						binIsGuestUint8: bin instanceof Uint8Array,
						binHostAccess,
						binBytes: Array.from(bin),
						digestedLen: digested.length
					};
				}`
			},
			{ prelude: givePrelude, seed: 's3', memory_mib: 32 },
			controller.signal
		);
		try {
			await guests.start(
				id,
				{ kind: 'test', path: ['check'], input: '{}', ctx: '{}', invocation: 'inv-3' },
				controller.signal
			);
			const turn = await guests.give(
				id,
				{ ids: [1], texts: ['{"ok":true}'], bins: [[new Uint8Array([7, 8, 9])]] },
				controller.signal
			);
			expect(turn.taken[0]?.[0]).toBe('ok');
			expect(JSON.parse(turn.taken[0]?.[1] ?? '{}')).toEqual({
				idsIsGuestArray: true,
				binIsGuestUint8: true,
				binHostAccess: 'BLOCKED:ReferenceError',
				binBytes: [7, 8, 9],
				digestedLen: 32
			});
		} finally {
			await guests.close(id);
		}
	});

	it('prevents infinite-loop Array.prototype["0"] and Uint8Array.prototype.byteLength getters/setters from hanging the host', async () => {
		// 1. Poisoned Array.prototype["0"] setter/getter + Uint8Array.prototype.byteLength getter + Object.prototype.get/set:
		//    dense give()/start()/take() and digest() still complete cleanly without invoking guest prototype accessors.
		const givePrelude = `
			let phase = 0;
			let final = null;
			globalThis.__bridges = [$0, $1, $2, $3];
			return {
				start(kind, path) {
					phase = 1;
					globalThis.__fuselageGuest.poison(path);
				},
				take() {
					if (phase === 1) {
						phase = 2;
						return [null, [['get', '[]', 'site', 1]], [[new Uint8Array([4, 5, 6])]], false];
					}
					return [final, [], [], false];
				},
				give(ids, texts, bins) {
					const out = globalThis.__fuselageGuest.afterGive(ids, texts, bins);
					final = ['ok', JSON.stringify(out)];
				}
			};
		`;
		const guests = node_guests({ cpu_ms: 250 });
		const controller = new AbortController();
		const id = await guests.open(
			{
				source: `
					export function poison(path) {
						Object.defineProperty(Array.prototype, '0', {
							get() { for (;;) {} },
							set() { for (;;) {} },
							configurable: true
						});
						Object.defineProperty(Uint8Array.prototype, 'byteLength', {
							get() { for (;;) {} },
							configurable: true
						});
						Object.defineProperty(Uint8Array.prototype, 'length', {
							get() { for (;;) {} },
							configurable: true
						});
						Object.defineProperty(Object.prototype, 'get', {
							get() { for (;;) {} },
							configurable: true
						});
						Object.defineProperty(Object.prototype, 'set', {
							get() { for (;;) {} },
							configurable: true
						});
						return path[0];
					}
					export function afterGive(ids, texts, bins) {
						const [, , $2] = globalThis.__bridges;
						const bin = bins[0][0];
						const digest = $2('SHA-256', bin);
						return { id: ids[0], text: texts[0], firstByte: bin[0], digestByte0: digest[0] };
					}
				`
			},
			{ prelude: givePrelude, seed: 'poison-seed', memory_mib: 32 },
			controller.signal
		);
		try {
			const firstTurn = await guests.start(
				id,
				{ kind: 'test', path: ['poison'], input: '{}', ctx: '{}', invocation: 'inv-poison' },
				controller.signal
			);
			expect(firstTurn.taken[2][0]?.[0]).toBeInstanceOf(Uint8Array);
			expect(Array.from(firstTurn.taken[2][0]?.[0] ?? [])).toEqual([4, 5, 6]);

			const secondTurn = await guests.give(
				id,
				{ ids: [1], texts: ['{"ok":true}'], bins: [[new Uint8Array([9, 8, 7])]] },
				controller.signal
			);
			expect(secondTurn.taken[0]?.[0]).toBe('ok');
			const parsed = JSON.parse(secondTurn.taken[0]?.[1] ?? '{}');
			expect(parsed.id).toBe(1);
			expect(parsed.text).toBe('{"ok":true}');
			expect(parsed.firstByte).toBe(9);
			expect(typeof parsed.digestByte0).toBe('number');
		} finally {
			await guests.close(id);
		}

		// 2. Sparse array returned from take() hits Array.prototype["0"] infinite getter strictly INSIDE
		//    the VM timeout (`ERR_SCRIPT_EXECUTION_TIMEOUT`) instead of hanging the host event loop.
		const sparsePrelude = compile_prelude_script(`
			return {
				start() { globalThis.__fuselageGuest.arm(); },
				take() { return globalThis.__fuselageGuest.sparse(); },
				give() {}
			};
		`);
		const sparseMod = compile_module_script(
			`
				export function arm() {
					Object.defineProperty(Array.prototype, '0', {
						get() { for (;;) {} },
						set() { for (;;) {} },
						configurable: true
					});
				}
				export function sparse() {
					// Hole at index 0 triggers Array.prototype["0"] getter when snapshotting
					const arr = new Array(1);
					return [arr, [], [], false];
				}
			`,
			() => {
				throw new Error('no imports');
			}
		);
		const said: GuestSaid = { lines: [], chars: 0, dropped: 0 };
		const realm = create_guest_realm(
			sparsePrelude,
			[console_hook(said), random_stream('sparse-seed'), digest_hook(), () => undefined],
			100
		);
		realm.loadModule(sparseMod, 100);
		realm.start(100, 'test', ['arm'], '{}', '{}', 'inv-sparse');
		let caught: unknown;
		try {
			realm.take(60);
		} catch (error) {
			caught = error;
		}
		expect(is_guest_timeout(caught)).toBe(true);

		// 3. Even if a guest defines an infinite-loop setter on globalThis.__fuselageGuest during module load,
		//    loadModule uses Reflect.defineProperty and never hangs the host.
		const setterMod = compile_module_script(
			`
				Object.defineProperty(globalThis, '__fuselageGuest', {
					set() { for (;;) {} },
					configurable: true
				});
				export function run() { return 42; }
			`,
			() => {
				throw new Error('no imports');
			}
		);
		const realm2 = create_guest_realm(
			compile_prelude_script(HARNESS_PRELUDE),
			[console_hook(said), random_stream('setter-seed'), digest_hook(), () => undefined],
			100
		);
		realm2.loadModule(setterMod, 100);
		realm2.start(100, 'test', ['run'], '{}', '{}', 'inv-setter');
		expect(realm2.take(100)).toEqual([['ok', '42'], [], [], false]);
	});
});
