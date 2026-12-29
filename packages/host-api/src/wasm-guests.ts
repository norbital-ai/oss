// `wasm_guests`: a 100% runtime-agnostic QuickJS-NG WebAssembly guest runner (`HostPorts.guests`,
// `GuestIsolatesPort`) with zero `node:*` or `bun:*` dependencies. Works identically across Bun,
// Node.js, Deno, Cloudflare Workers, and browsers with real linear-memory caps (`memory_mib`),
// bounded C/JS stack limits, interrupt-handler CPU budgets, and binary `$bin` `Uint8Array` crossings.
import variant from '@jitl/quickjs-ng-wasmfile-release-sync';
import {
	newQuickJSWASMModuleFromVariant,
	type QuickJSContext,
	type QuickJSHandle,
	type QuickJSRuntime,
	type QuickJSWASMModule
} from 'quickjs-emscripten-core';
import { sha256HexBytes } from '@norbital-ai/store/values-pure';
import { Predicate, Schema } from 'effect';
import {
	type GuestProgram,
	GuestTaken,
	HOST_LIMITS,
	type HostFailure,
	type HostPorts
} from './index.ts';
import {
	admitConsoleLine,
	chargeCrossingNode,
	chargeDigestBytes,
	chargeRandomBytes,
	GUEST_CONSOLE,
	GUEST_CRYPTO,
	MEMBRANE_CROSSING
} from './node/membrane-budget.kernel.ts';
import { uuidv7 } from './uuid.ts';
import {
	advanceWasmBudget,
	clampWasmMemoryLimitBytes,
	classifyWasmError,
	computeWasmStackLimitBytes,
	WASM_MEMORY_BOUNDS
} from './wasm-guests.kernel.ts';

type GuestIsolatesPort = HostPorts['guests'];
type GuestSessionOptions = Parameters<GuestIsolatesPort['open']>[1];

const utf8Encoder = new TextEncoder();

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

const disposeHandle = (handle: QuickJSHandle | undefined): void => {
	if (handle !== undefined && handle.alive) handle.dispose();
};

const failure = (code: 'cpu_budget' | 'memory' | 'interrupted', message: string): HostFailure => ({
	_tag: 'HostFailure',
	code,
	phase: 'guest',
	message
});

const hexToBytes = (hex: string): Uint8Array => {
	const out = new Uint8Array(hex.length >>> 1);
	for (let i = 0; i < out.length; i++) {
		out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
};

const pureSha256 = (bytes: Uint8Array): Uint8Array => hexToBytes(sha256HexBytes(bytes));

/** Deterministic SHA-256-CTR entropy stream (zero `node:crypto`), capped per call and per invocation. */
const makePureRandomStream = (
	seed: string,
	maxBytes: number = GUEST_CRYPTO.maxSessionRandomBytes
): ((n: unknown) => Uint8Array) => {
	const seedKey = pureSha256(utf8Encoder.encode(seed));
	const counterBlock = new Uint8Array(40);
	counterBlock.set(seedKey, 0);
	const counterView = new DataView(counterBlock.buffer, 32, 8);
	let counter = 0;
	let currentBlock: Uint8Array = new Uint8Array(0);
	let blockOffset = 0;
	let used = 0;

	const refill = (): void => {
		const hi = Math.floor(counter / 0x1_0000_0000) >>> 0;
		const lo = counter >>> 0;
		counterView.setUint32(0, hi, false);
		counterView.setUint32(4, lo, false);
		counter += 1;
		currentBlock = pureSha256(counterBlock);
		blockOffset = 0;
	};

	return (n) => {
		const charged = chargeRandomBytes(used, n, GUEST_CRYPTO.maxRandomCallBytes, maxBytes);
		if (!charged.ok) {
			if (charged.reason === 'call_limit') throw new Error('random takes 0 to 65536 bytes');
			throw new Error(`random exceeded the invocation limit of ${maxBytes} bytes`);
		}
		used = charged.nextUsed;
		if (typeof n !== 'number' || n === 0) return new Uint8Array(0);
		const out = new Uint8Array(n);
		let written = 0;
		while (written < n) {
			if (blockOffset >= currentBlock.length) refill();
			const take = Math.min(n - written, currentBlock.length - blockOffset);
			out.set(currentBlock.subarray(blockOffset, blockOffset + take), written);
			blockOffset += take;
			written += take;
		}
		return out;
	};
};

/**
 * Pristine guest-side `Uint8Array` bridge evaluated before any prelude or guest code runs:
 * captures `%Uint8Array%` and `%TypedArray%.prototype` internal slot getters so guest prototype
 * tampering or spoofed `byteLength` getters cannot corrupt host binary transfers.
 */
const CONTEXT_HELPERS_SOURCE = `(function () {
	'use strict';
	const _Uint8Array = Uint8Array;
	const _getPrototypeOf = Object.getPrototypeOf;
	const _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
	const _apply = Reflect.apply;
	const _typedArrayProto = _getPrototypeOf(_Uint8Array.prototype);
	const _getTag = _getOwnPropertyDescriptor(_typedArrayProto, Symbol.toStringTag).get;
	const _getBuffer = _getOwnPropertyDescriptor(_typedArrayProto, 'buffer').get;
	const _getByteOffset = _getOwnPropertyDescriptor(_typedArrayProto, 'byteOffset').get;
	const _getByteLength = _getOwnPropertyDescriptor(_typedArrayProto, 'byteLength').get;
	return {
		makeU8(ab) {
			return new _Uint8Array(ab);
		},
		readU8(v) {
			if (v === null || typeof v !== 'object') return undefined;
			let tag;
			try {
				tag = _apply(_getTag, v, []);
			} catch {
				return undefined;
			}
			if (tag !== 'Uint8Array') return undefined;
			return [
				_apply(_getBuffer, v, []),
				_apply(_getByteOffset, v, []),
				_apply(_getByteLength, v, [])
			];
		}
	};
})()`;

const LOWERED_WRAPPER_PREFIX = "(function () { 'use strict';\n";

const adjustGuestStack = (text: string, bias: number): string => {
	if (bias === 0 || !text.includes('guest.mjs:')) return text;
	return text.replace(
		/\bguest\.mjs:(\d+)(?::(\d+))?/g,
		(_all, line: string, col: string | undefined) =>
			`guest.mjs:${Math.max(1, Number(line) - bias)}${col === undefined ? '' : `:${col}`}`
	);
};

const normalizeTakenLines = (taken: GuestTaken, bias: number): GuestTaken => {
	if (bias === 0) return taken;
	const [final, calls, bins, ranTimer] = taken;
	const nextFinal =
		final !== null && final[0] === 'error'
			? final.length === 5
				? ([final[0], final[1], final[2], adjustGuestStack(final[3], bias), final[4]] as const)
				: ([final[0], final[1], final[2], adjustGuestStack(final[3], bias)] as const)
			: final;
	const nextCalls = calls.map(
		([member, args, site, id]) => [member, args, adjustGuestStack(site, bias), id] as const
	);
	return [nextFinal, nextCalls, bins, ranTimer];
};

const toGuestUint8ArrayResult = (
	ctx: QuickJSContext,
	makeU8Fn: QuickJSHandle,
	bytes: Uint8Array
): { readonly value: QuickJSHandle } | { readonly error: QuickJSHandle } => {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	const ab = ctx.newArrayBuffer(copy.buffer);
	try {
		const res = ctx.callFunction(makeU8Fn, ctx.undefined, ab);
		if (res.error !== undefined) return { error: res.error };
		return { value: res.value };
	} finally {
		disposeHandle(ab);
	}
};

const readArrayLength = (ctx: QuickJSContext, handle: QuickJSHandle): number | undefined => {
	const lenHandle = ctx.getProp(handle, 'length');
	try {
		if (ctx.typeof(lenHandle) !== 'number') return undefined;
		const len = ctx.getNumber(lenHandle);
		return Number.isInteger(len) && len >= 0 ? len : undefined;
	} finally {
		disposeHandle(lenHandle);
	}
};

type GuestUint8Result =
	| Readonly<{ readonly kind: 'ok'; readonly bytes: Uint8Array }>
	| Readonly<{ readonly kind: 'not_u8' }>
	| Readonly<{ readonly kind: 'oom' }>;

const fromGuestUint8Array = (
	ctx: QuickJSContext,
	readU8Fn: QuickJSHandle,
	handle: QuickJSHandle,
	maxBytes?: number
): GuestUint8Result => {
	const res = ctx.callFunction(readU8Fn, ctx.undefined, handle);
	if (res.error !== undefined) {
		const parsed = inspectQuickJsError(ctx, res.error);
		const errKind = classifyWasmError({
			isNullOom: parsed.isNullOom,
			message: parsed.message,
			timedOut: false,
			aborted: false
		});
		return errKind === 'memory' ? { kind: 'oom' } : { kind: 'not_u8' };
	}
	const tuple = res.value;
	try {
		if (ctx.typeof(tuple) !== 'object' || readArrayLength(ctx, tuple) !== 3) {
			return { kind: 'not_u8' };
		}
		const lenHandle = ctx.getProp(tuple, 2);
		let byteLength: number;
		try {
			if (ctx.typeof(lenHandle) !== 'number') return { kind: 'not_u8' };
			byteLength = ctx.getNumber(lenHandle);
		} finally {
			disposeHandle(lenHandle);
		}
		if (!Number.isInteger(byteLength) || byteLength < 0) return { kind: 'not_u8' };
		if (maxBytes !== undefined && byteLength > maxBytes) {
			throw new Error(`binary payload exceeded ${maxBytes} bytes`);
		}
		if (byteLength === 0) return { kind: 'ok', bytes: new Uint8Array(0) };
		const offHandle = ctx.getProp(tuple, 1);
		let byteOffset: number;
		try {
			byteOffset = ctx.getNumber(offHandle);
		} finally {
			disposeHandle(offHandle);
		}
		const bufHandle = ctx.getProp(tuple, 0);
		try {
			const abLife = ctx.getArrayBuffer(bufHandle);
			try {
				const slice = abLife.value.subarray(byteOffset, byteOffset + byteLength);
				const out = new Uint8Array(slice.byteLength);
				out.set(slice);
				return { kind: 'ok', bytes: out };
			} finally {
				abLife.dispose();
			}
		} finally {
			disposeHandle(bufHandle);
		}
	} finally {
		disposeHandle(tuple);
	}
};

type ParsedQuickJsError = Readonly<{
	readonly isNullOom: boolean;
	readonly name: string;
	readonly message: string;
}>;

const inspectQuickJsError = (ctx: QuickJSContext, errHandle: QuickJSHandle): ParsedQuickJsError => {
	try {
		const dumped: unknown = ctx.dump(errHandle);
		if (dumped === null)
			return { isNullOom: true, name: 'InternalError', message: 'out of memory' };
		if (typeof dumped === 'string') return { isNullOom: false, name: 'Error', message: dumped };
		if (isRecord(dumped)) {
			const name = typeof dumped['name'] === 'string' ? dumped['name'] : 'Error';
			const message = typeof dumped['message'] === 'string' ? dumped['message'] : String(dumped);
			return { isNullOom: false, name, message };
		}
		return { isNullOom: false, name: 'Error', message: String(dumped) };
	} finally {
		disposeHandle(errHandle);
	}
};

const toHostGuestError = (parsed: ParsedQuickJsError): Error => {
	if (parsed.name === 'SyntaxError') return new SyntaxError(parsed.message);
	if (parsed.name === 'TypeError') return new TypeError(parsed.message);
	if (parsed.name === 'RangeError') return new RangeError(parsed.message);
	if (parsed.name === 'ReferenceError') return new ReferenceError(parsed.message);
	const err = new Error(parsed.message);
	err.name = parsed.name;
	return err;
};

/** `wasm_guests` options: CPU budget, meters, optional multi-algorithm digest, and optional module lowerer. */
export type WasmGuestsOptions = {
	/** Each session's CPU budget, its module evaluation included (default `HOST_LIMITS.guestCpuMs`); past it, `cpu_budget`. */
	readonly cpu_ms?: number | undefined;
	/** Every run's metered nanoseconds, by session. */
	readonly meter?: ((session: string, nanos: bigint) => void) | undefined;
	/** Every wave of `ctx` calls a session sends the host (one round trip), by session: how many calls it carries. */
	readonly crossed?: ((session: string, calls: number) => void) | undefined;
	/** Optional digest hook (e.g. Node SHA-1/256/384/512); when omitted, uses pure zero-dep SHA-256. */
	readonly digest?: ((name: unknown, bytes: unknown) => Uint8Array) | undefined;
	/** Optional ES-module-to-classic-script lowerer; when omitted, QuickJS-NG evaluates ES modules natively. */
	readonly lowerModule?: ((source: string) => string) | undefined;
};

type WasmModuleSlot = {
	readonly module: QuickJSWASMModule;
	activeSessions: number;
	tainted: boolean;
};

type SaidBuffer = {
	readonly lines: [level: string, line: string][];
	chars: number;
	dropped: number;
};

type WasmSession = {
	readonly slot: WasmModuleSlot;
	readonly rt: QuickJSRuntime;
	readonly ctx: QuickJSContext;
	readonly makeU8Fn: QuickJSHandle;
	readonly readU8Fn: QuickJSHandle;
	readonly startFn: QuickJSHandle;
	readonly takeFn: QuickJSHandle;
	readonly giveFn: QuickJSHandle;
	readonly said: SaidBuffer;
	readonly budgetMs: number;
	readonly memoryMib: number;
	readonly lineBias: number;
	usedMs: number;
	oomTainted: boolean;
	disposed: boolean;
};

/**
 * A 100% runtime-agnostic QuickJS-NG WebAssembly guest runner (`HostPorts.guests`).
 * Runs untrusted scripts (such as Norbius `run_js` / `once: true`) inside an isolated WebAssembly
 * QuickJS-NG runtime with real memory caps, stack limits, and interrupt-driven CPU budgets.
 */
export const wasm_guests = (options: WasmGuestsOptions = {}): GuestIsolatesPort => {
	const budgetMs = options.cpu_ms ?? HOST_LIMITS.guestCpuMs;
	const sessions = new Map<string, WasmSession>();
	let currentSlot: WasmModuleSlot | undefined;
	let loadingSlot: Promise<WasmModuleSlot> | undefined;

	const acquireSlot = async (): Promise<WasmModuleSlot> => {
		if (currentSlot !== undefined && !currentSlot.tainted) return currentSlot;
		if (loadingSlot === undefined) {
			const next = newQuickJSWASMModuleFromVariant(variant).then((module): WasmModuleSlot => ({
				module,
				activeSessions: 0,
				tainted: false
			}));
			loadingSlot = next;
			try {
				const loaded = await next;
				if (loadingSlot === next) {
					currentSlot = loaded;
					loadingSlot = undefined;
				}
				return loaded;
			} catch (error) {
				if (loadingSlot === next) loadingSlot = undefined;
				throw error;
			}
		}
		const loaded = await loadingSlot;
		return loaded.tainted ? acquireSlot() : loaded;
	};

	const detachSlot = (slot: WasmModuleSlot): void => {
		slot.tainted = true;
		if (currentSlot === slot) currentSlot = undefined;
	};

	const disposeSession = (id: string, session: WasmSession): void => {
		sessions.delete(id);
		if (session.disposed) return;
		session.disposed = true;
		session.slot.activeSessions = Math.max(0, session.slot.activeSessions - 1);

		session.rt.removeInterruptHandler();
		// Raise memory limit before freeing handles/context so QuickJS teardown never stalls on OOM.
		session.rt.setMemoryLimit(-1);
		disposeHandle(session.startFn);
		disposeHandle(session.takeFn);
		disposeHandle(session.giveFn);
		disposeHandle(session.makeU8Fn);
		disposeHandle(session.readU8Fn);

		try {
			if (session.ctx.alive) session.ctx.dispose();
		} catch {
			session.oomTainted = true;
			detachSlot(session.slot);
		}

		if (session.oomTainted) {
			// QuickJS-NG 0.12.1 can assert `list_empty(&rt->gc_obj_list)` inside `JS_FreeRuntime`
			// after a Promise-job OOM; detaching the WASM module slot lets GC reclaim its linear
			// memory cleanly without aborting concurrent healthy sessions on the same slot.
			detachSlot(session.slot);
			return;
		}

		try {
			if (session.rt.alive) session.rt.dispose();
		} catch {
			detachSlot(session.slot);
		}
	};

	const billSlice = (
		id: string,
		session: WasmSession,
		elapsedMs: number,
		timedOut: boolean
	): boolean => {
		const step = advanceWasmBudget(session.usedMs, session.budgetMs, elapsedMs, timedOut);
		const billedMs = step.nextUsedMs - session.usedMs;
		session.usedMs = step.nextUsedMs;
		if (billedMs > 0) options.meter?.(id, BigInt(Math.round(billedMs * 1_000_000)));
		return step.exhausted;
	};

	const buildClassifiedError = (
		session: WasmSession,
		parsed: ParsedQuickJsError,
		timedOut: boolean,
		aborted: boolean
	): HostFailure | Error => {
		const kind = classifyWasmError({
			isNullOom: parsed.isNullOom,
			message: parsed.message,
			timedOut,
			aborted
		});
		if (kind === 'memory') {
			session.oomTainted = true;
			session.rt.setMemoryLimit(-1);
			return failure('memory', `the invocation exceeded its ${session.memoryMib} MiB memory limit`);
		}
		if (kind === 'interrupted') {
			return failure('interrupted', 'the guest call was aborted');
		}
		if (kind === 'cpu_budget') {
			return failure('cpu_budget', `the invocation used its ${session.budgetMs} ms of guest CPU`);
		}
		return toHostGuestError(parsed);
	};

	const runSlice = <A>(
		id: string,
		session: WasmSession,
		signal: AbortSignal,
		work: (
			checkInterruptState: () => { readonly timedOut: boolean; readonly aborted: boolean }
		) => A
	): A => {
		if (signal.aborted) {
			disposeSession(id, session);
			throw failure('interrupted', 'the guest call was aborted');
		}
		const before = advanceWasmBudget(session.usedMs, session.budgetMs, 0, false);
		if (before.exhausted) {
			disposeSession(id, session);
			throw failure('cpu_budget', `the invocation used its ${session.budgetMs} ms of guest CPU`);
		}
		const startedAt = performance.now();
		const deadline = startedAt + before.remainingMs;
		let timedOut = false;
		let aborted = false;

		session.rt.setInterruptHandler(() => {
			if (signal.aborted) {
				aborted = true;
				return true;
			}
			if (performance.now() >= deadline) {
				timedOut = true;
				return true;
			}
			return false;
		});

		try {
			const answer = work(() => ({ timedOut, aborted: aborted || signal.aborted }));
			const elapsedMs = Math.max(0, performance.now() - startedAt);
			const exhausted = billSlice(id, session, elapsedMs, timedOut);
			if (aborted || signal.aborted) {
				disposeSession(id, session);
				throw failure('interrupted', 'the guest call was aborted');
			}
			if (exhausted) {
				disposeSession(id, session);
				throw failure('cpu_budget', `the invocation used its ${session.budgetMs} ms of guest CPU`);
			}
			return answer;
		} catch (error) {
			if (!session.disposed) {
				const elapsedMs = Math.max(0, performance.now() - startedAt);
				const cpuTimedOut =
					timedOut ||
					(Predicate.isTagged(error, 'HostFailure') &&
						'code' in error &&
						error.code === 'cpu_budget');
				billSlice(id, session, elapsedMs, cpuTimedOut);
				disposeSession(id, session);
			}
			if (Predicate.isTagged(error, 'HostFailure')) throw error;
			throw error instanceof Error ? error : new Error(String(error));
		} finally {
			if (!session.disposed) session.rt.removeInterruptHandler();
		}
	};

	const drainJobs = (
		session: WasmSession,
		stateOf: () => { readonly timedOut: boolean; readonly aborted: boolean }
	): void => {
		for (;;) {
			const jobs = session.rt.executePendingJobs();
			if (jobs.error !== undefined) {
				const parsed = inspectQuickJsError(session.ctx, jobs.error);
				const { timedOut, aborted } = stateOf();
				throw buildClassifiedError(session, parsed, timedOut, aborted);
			}
			if (jobs.value === 0) break;
		}
	};

	const extractTaken = (
		session: WasmSession,
		stateOf: () => { readonly timedOut: boolean; readonly aborted: boolean }
	): unknown => {
		const res = session.ctx.callFunction(session.takeFn, session.ctx.undefined);
		if (res.error !== undefined) {
			const parsed = inspectQuickJsError(session.ctx, res.error);
			const { timedOut, aborted } = stateOf();
			throw buildClassifiedError(session, parsed, timedOut, aborted);
		}
		const takenHandle = res.value;
		try {
			if (readArrayLength(session.ctx, takenHandle) !== 4) {
				throw new Error('guest take() did not return a 4-tuple');
			}
			const stateHandle = session.ctx.getProp(takenHandle, 0);
			let rawState: unknown;
			try {
				rawState = session.ctx.dump(stateHandle);
			} finally {
				disposeHandle(stateHandle);
			}

			const callsHandle = session.ctx.getProp(takenHandle, 1);
			let rawCalls: unknown;
			try {
				rawCalls = session.ctx.dump(callsHandle);
			} finally {
				disposeHandle(callsHandle);
			}

			const binsHandle = session.ctx.getProp(takenHandle, 2);
			const bins: Uint8Array[][] = [];
			try {
				const outerLen = readArrayLength(session.ctx, binsHandle);
				if (outerLen === undefined) throw new Error('guest take() returned invalid bins');
				let crossingBudget = { handles: 0, binaryBytes: 0 };
				for (let i = 0; i < outerLen; i++) {
					const outerCharge = chargeCrossingNode(crossingBudget, 0, MEMBRANE_CROSSING);
					if (!outerCharge.ok) throw new Error('guest crossing exceeded handle budget');
					crossingBudget = outerCharge.next;
					const rowHandle = session.ctx.getProp(binsHandle, i);
					try {
						const innerLen = readArrayLength(session.ctx, rowHandle);
						if (innerLen === undefined) throw new Error('guest take() returned invalid bin row');
						const row: Uint8Array[] = [];
						for (let j = 0; j < innerLen; j++) {
							const cellHandle = session.ctx.getProp(rowHandle, j);
							try {
								const remainingBytes =
									MEMBRANE_CROSSING.maxBinaryBytes - crossingBudget.binaryBytes;
								const readRes = fromGuestUint8Array(
									session.ctx,
									session.readU8Fn,
									cellHandle,
									remainingBytes
								);
								if (readRes.kind === 'oom') {
									session.oomTainted = true;
									session.rt.setMemoryLimit(-1);
									throw failure(
										'memory',
										`the invocation exceeded its ${session.memoryMib} MiB memory limit`
									);
								}
								if (readRes.kind !== 'ok') {
									throw new Error('guest take() returned non-Uint8Array binary');
								}
								const bytes = readRes.bytes;
								const cellCharge = chargeCrossingNode(
									crossingBudget,
									bytes.byteLength,
									MEMBRANE_CROSSING
								);
								if (!cellCharge.ok) throw new Error('guest crossing exceeded binary budget');
								crossingBudget = cellCharge.next;
								row.push(bytes);
							} finally {
								disposeHandle(cellHandle);
							}
						}
						bins.push(row);
					} finally {
						disposeHandle(rowHandle);
					}
				}
			} finally {
				disposeHandle(binsHandle);
			}

			const moreHandle = session.ctx.getProp(takenHandle, 3);
			let rawMore: unknown;
			try {
				rawMore = session.ctx.dump(moreHandle);
			} finally {
				disposeHandle(moreHandle);
			}

			// If PRELUDE's `ended()` caught a QuickJS OOM/interrupt `InternalError`, classify it
			// immediately inside the slice so `'memory'` always takes precedence over `'cpu_budget'`.
			if (
				Array.isArray(rawState) &&
				rawState[0] === 'error' &&
				rawState[1] === 'InternalError' &&
				typeof rawState[2] === 'string'
			) {
				const kind = classifyWasmError({
					isNullOom: false,
					message: rawState[2],
					timedOut: false,
					aborted: stateOf().aborted
				});
				if (kind === 'memory') {
					session.oomTainted = true;
					session.rt.setMemoryLimit(-1);
					throw failure(
						'memory',
						`the invocation exceeded its ${session.memoryMib} MiB memory limit`
					);
				}
			}

			return [rawState, rawCalls, bins, rawMore];
		} finally {
			disposeHandle(takenHandle);
		}
	};

	const completeTurn = async (
		id: string,
		session: WasmSession,
		rawTaken: unknown,
		signal: AbortSignal
	) => {
		let taken: GuestTaken;
		try {
			taken = normalizeTakenLines(
				await Schema.decodeUnknownPromise(GuestTaken)(rawTaken),
				session.lineBias
			);
		} catch (error) {
			disposeSession(id, session);
			throw error;
		}
		// QuickJS-NG propagates OOM into async Promise rejections caught by PRELUDE's `ended()`;
		// classify `InternalError` final states so allocation bombs fail closed with `HostFailure('memory')`.
		const final = taken[0];
		if (final !== null && final[0] === 'error' && final[1] === 'InternalError') {
			const kind = classifyWasmError({
				isNullOom: false,
				message: final[2],
				timedOut: false,
				aborted: signal.aborted
			});
			if (kind === 'memory') {
				session.oomTainted = true;
				disposeSession(id, session);
				throw failure(
					'memory',
					`the invocation exceeded its ${session.memoryMib} MiB memory limit`
				);
			}
			if (kind === 'interrupted') {
				disposeSession(id, session);
				throw failure('interrupted', 'the guest call was aborted');
			}
			if (kind === 'cpu_budget') {
				disposeSession(id, session);
				throw failure('cpu_budget', `the invocation used its ${session.budgetMs} ms of guest CPU`);
			}
		}
		if (taken[1].length > 0) options.crossed?.(id, taken[1].length);
		const lines = session.said.lines.splice(0);
		const dropped = session.said.dropped;
		session.said.dropped = 0;
		session.said.chars = 0;
		return { taken, lines, dropped };
	};

	const getSession = (id: string): WasmSession => {
		const session = sessions.get(id);
		if (session === undefined) throw new Error('the guest session is closed');
		return session;
	};

	return {
		open: async (
			program: GuestProgram,
			sessionOptions: GuestSessionOptions,
			signal: AbortSignal
		) => {
			if (signal.aborted) throw failure('interrupted', 'the guest call was aborted');
			// Lower module BEFORE creating a WASM runtime so syntax errors fail fast with exact diagnostics.
			const loweredCode =
				program.script !== undefined
					? program.script
					: options.lowerModule !== undefined
						? options.lowerModule(program.source)
						: undefined;
			const lineBias =
				loweredCode !== undefined && loweredCode.startsWith(LOWERED_WRAPPER_PREFIX) ? 1 : 0;

			const id = uuidv7();
			const memoryBytes = clampWasmMemoryLimitBytes(sessionOptions.memory_mib);
			const memoryMib = Math.round(memoryBytes / (1024 * 1024));
			const stackBytes = computeWasmStackLimitBytes(memoryBytes);
			const slot = await acquireSlot();

			if (signal.aborted) throw failure('interrupted', 'the guest call was aborted');

			const rt = slot.module.newRuntime();
			rt.setMemoryLimit(memoryBytes);
			rt.setMaxStackSize(stackBytes);
			rt.setModuleLoader((moduleName) => ({
				error: new Error(`guest.mjs is one module; it imports '${moduleName}'`)
			}));
			slot.activeSessions += 1;

			const said: SaidBuffer = { lines: [], chars: 0, dropped: 0 };
			const nextRandom = makePureRandomStream(sessionOptions.seed);
			let digestUsed = 0;

			let ctx: QuickJSContext | undefined;
			let makeU8Fn: QuickJSHandle | undefined;
			let readU8Fn: QuickJSHandle | undefined;
			let startFn: QuickJSHandle | undefined;
			let takeFn: QuickJSHandle | undefined;
			let giveFn: QuickJSHandle | undefined;
			let cleanedUp = false;

			const cleanupOpening = (oom: boolean): void => {
				if (cleanedUp) return;
				cleanedUp = true;
				slot.activeSessions = Math.max(0, slot.activeSessions - 1);
				rt.removeInterruptHandler();
				rt.setMemoryLimit(-1);
				disposeHandle(startFn);
				disposeHandle(takeFn);
				disposeHandle(giveFn);
				disposeHandle(makeU8Fn);
				disposeHandle(readU8Fn);
				try {
					if (ctx !== undefined && ctx.alive) ctx.dispose();
				} catch {
					oom = true;
					detachSlot(slot);
				}
				if (oom) {
					detachSlot(slot);
					return;
				}
				try {
					if (rt.alive) rt.dispose();
				} catch {
					detachSlot(slot);
				}
			};

			const bootstrapDeadline = performance.now() + Math.max(budgetMs, 5_000);
			let openStart = performance.now();
			let activeDeadline = bootstrapDeadline;
			let timedOut = false;
			let aborted = false;
			rt.setInterruptHandler(() => {
				if (signal.aborted) {
					aborted = true;
					return true;
				}
				if (performance.now() >= activeDeadline) {
					timedOut = true;
					return true;
				}
				return false;
			});

			let openOom = false;
			const buildOpenError = (
				activeCtx: QuickJSContext,
				errHandle: QuickJSHandle,
				billGuest: boolean
			): HostFailure | Error => {
				const parsed = inspectQuickJsError(activeCtx, errHandle);
				const elapsedMs = billGuest ? Math.max(0, performance.now() - openStart) : 0;
				const kind = classifyWasmError({
					isNullOom: parsed.isNullOom,
					message: parsed.message,
					timedOut,
					aborted: aborted || signal.aborted
				});
				if (billGuest) {
					const billedStep = advanceWasmBudget(0, budgetMs, elapsedMs, kind === 'cpu_budget');
					if (billedStep.nextUsedMs > 0) {
						options.meter?.(id, BigInt(Math.round(billedStep.nextUsedMs * 1_000_000)));
					}
				}
				if (kind === 'memory') {
					openOom = true;
					rt.setMemoryLimit(-1);
					return failure('memory', `the invocation exceeded its ${memoryMib} MiB memory limit`);
				}
				if (kind === 'interrupted') {
					return failure('interrupted', 'the guest call was aborted');
				}
				if (kind === 'cpu_budget') {
					return failure('cpu_budget', `the invocation used its ${budgetMs} ms of guest CPU`);
				}
				return toHostGuestError(parsed);
			};

			try {
				ctx = rt.newContext();
				const activeCtx = ctx;

				// 1. Install pristine Uint8Array helpers before any untrusted code runs (not billed to guest).
				const helpersRes = activeCtx.evalCode(CONTEXT_HELPERS_SOURCE, 'fuselage:wasm-helpers', {
					type: 'global'
				});
				if (helpersRes.error !== undefined)
					throw buildOpenError(activeCtx, helpersRes.error, false);
				const helpersObj = helpersRes.value;
				try {
					makeU8Fn = activeCtx.getProp(helpersObj, 'makeU8');
					readU8Fn = activeCtx.getProp(helpersObj, 'readU8');
				} finally {
					disposeHandle(helpersObj);
				}

				const boundMakeU8 = makeU8Fn;
				const boundReadU8 = readU8Fn;

				// 2 & 3. Construct host bridge callbacks and evaluate prelude inside one leak-free guard.
				let fn0: QuickJSHandle | undefined;
				let fn1: QuickJSHandle | undefined;
				let fn2: QuickJSHandle | undefined;
				let fn3: QuickJSHandle | undefined;
				let preludeFactory: QuickJSHandle | undefined;
				let apiObj: QuickJSHandle | undefined;
				try {
					fn0 = activeCtx.newFunction('say', (levelHandle, lineHandle) => {
						const level: unknown =
							levelHandle !== undefined && activeCtx.typeof(levelHandle) === 'string'
								? activeCtx.getString(levelHandle)
								: undefined;
						const line: unknown =
							lineHandle !== undefined && activeCtx.typeof(lineHandle) === 'string'
								? activeCtx.getString(lineHandle)
								: undefined;
						const outcome = admitConsoleLine(
							{ lineCount: said.lines.length, chars: said.chars, dropped: said.dropped },
							level,
							line,
							GUEST_CONSOLE
						);
						said.chars = outcome.next.chars;
						said.dropped = outcome.next.dropped;
						if (outcome.kind === 'keep') said.lines.push([outcome.level, outcome.line]);
						return activeCtx.undefined;
					});

					fn1 = activeCtx.newFunction('random', (nHandle) => {
						const n: unknown =
							nHandle !== undefined && activeCtx.typeof(nHandle) === 'number'
								? activeCtx.getNumber(nHandle)
								: undefined;
						const bytes = nextRandom(n);
						return toGuestUint8ArrayResult(activeCtx, boundMakeU8, bytes);
					});

					fn2 = activeCtx.newFunction('digest', (nameHandle, bytesHandle) => {
						const algoName =
							nameHandle !== undefined && activeCtx.typeof(nameHandle) === 'string'
								? activeCtx.getString(nameHandle)
								: undefined;
						if (algoName === undefined || bytesHandle === undefined) {
							throw new Error(
								options.digest !== undefined
									? 'digest supports SHA-1, SHA-256, SHA-384, SHA-512'
									: 'digest supports SHA-256'
							);
						}
						const inputRes = fromGuestUint8Array(
							activeCtx,
							boundReadU8,
							bytesHandle,
							GUEST_CRYPTO.maxDigestBytes
						);
						if (inputRes.kind === 'oom') {
							throw new Error('out of memory');
						}
						if (inputRes.kind !== 'ok') {
							throw new Error(
								options.digest !== undefined
									? 'digest supports SHA-1, SHA-256, SHA-384, SHA-512'
									: 'digest supports SHA-256'
							);
						}
						const inputBytes = inputRes.bytes;
						const charged = chargeDigestBytes(
							digestUsed,
							inputBytes.byteLength,
							GUEST_CRYPTO.maxDigestBytes,
							GUEST_CRYPTO.maxSessionDigestBytes
						);
						if (!charged.ok) {
							if (charged.reason === 'call_limit') {
								throw new Error(
									`digest takes at most ${GUEST_CRYPTO.maxDigestBytes} bytes per call`
								);
							}
							throw new Error(
								`digest exceeded the invocation limit of ${GUEST_CRYPTO.maxSessionDigestBytes} bytes`
							);
						}
						let outputBytes: Uint8Array;
						if (options.digest !== undefined) {
							outputBytes = options.digest(algoName, inputBytes);
						} else {
							if (algoName.toUpperCase() !== 'SHA-256') {
								throw new Error('digest supports SHA-256');
							}
							outputBytes = pureSha256(inputBytes);
						}
						digestUsed = charged.nextUsed;
						return toGuestUint8ArrayResult(activeCtx, boundMakeU8, outputBytes);
					});

					fn3 = activeCtx.newFunction('asset', (shaHandle) => {
						if (shaHandle === undefined || activeCtx.typeof(shaHandle) !== 'string') {
							return activeCtx.undefined;
						}
						const sha = activeCtx.getString(shaHandle);
						const bytes =
							program.assets !== undefined && Object.hasOwn(program.assets, sha)
								? program.assets[sha]
								: undefined;
						if (bytes === undefined) return activeCtx.undefined;
						return toGuestUint8ArrayResult(activeCtx, boundMakeU8, bytes);
					});

					const factoryRes = activeCtx.evalCode(
						`(function ($0, $1, $2, $3) {\n${sessionOptions.prelude}\n})`,
						'fuselage:prelude',
						{ type: 'global' }
					);
					if (factoryRes.error !== undefined)
						throw buildOpenError(activeCtx, factoryRes.error, false);
					preludeFactory = factoryRes.value;
					const apiRes = activeCtx.callFunction(
						preludeFactory,
						activeCtx.undefined,
						fn0,
						fn1,
						fn2,
						fn3
					);
					if (apiRes.error !== undefined) throw buildOpenError(activeCtx, apiRes.error, false);
					apiObj = apiRes.value;
					startFn = activeCtx.getProp(apiObj, 'start');
					takeFn = activeCtx.getProp(apiObj, 'take');
					giveFn = activeCtx.getProp(apiObj, 'give');
					if (
						activeCtx.typeof(startFn) !== 'function' ||
						activeCtx.typeof(takeFn) !== 'function' ||
						activeCtx.typeof(giveFn) !== 'function'
					) {
						throw new Error('the prelude did not return its hooks');
					}
				} finally {
					disposeHandle(apiObj);
					disposeHandle(preludeFactory);
					disposeHandle(fn0);
					disposeHandle(fn1);
					disposeHandle(fn2);
					disposeHandle(fn3);
				}

				// 4. Evaluate guest module under the session's own CPU budget (matching `node_guests`).
				openStart = performance.now();
				activeDeadline = openStart + budgetMs;
				timedOut = false;
				const modRes =
					loweredCode !== undefined
						? activeCtx.evalCode(loweredCode, 'guest.mjs', { type: 'global' })
						: activeCtx.evalCode(program.source, 'guest.mjs', { type: 'module' });
				if (modRes.error !== undefined) throw buildOpenError(activeCtx, modRes.error, true);

				let modHandle = modRes.value;
				try {
					if (loweredCode === undefined) {
						const promiseState = activeCtx.getPromiseState(modHandle);
						if (promiseState.type === 'fulfilled' && promiseState.notAPromise !== true) {
							const unwrapped = promiseState.value;
							disposeHandle(modHandle);
							modHandle = unwrapped;
						} else if (promiseState.type === 'rejected') {
							const err = promiseState.error;
							disposeHandle(modHandle);
							throw buildOpenError(activeCtx, err, true);
						}
					}
					activeCtx.defineProp(activeCtx.global, '__fuselageGuest', {
						value: modHandle,
						configurable: true,
						enumerable: true
					});
				} finally {
					disposeHandle(modHandle);
				}

				const elapsedMs = Math.max(0, performance.now() - openStart);
				rt.removeInterruptHandler();
				const step = advanceWasmBudget(0, budgetMs, elapsedMs, timedOut);
				if (step.nextUsedMs > 0) {
					options.meter?.(id, BigInt(Math.round(step.nextUsedMs * 1_000_000)));
				}
				if (aborted || signal.aborted) {
					throw failure('interrupted', 'the guest call was aborted');
				}
				if (step.exhausted) {
					throw failure('cpu_budget', `the invocation used its ${budgetMs} ms of guest CPU`);
				}

				sessions.set(id, {
					slot,
					rt,
					ctx: activeCtx,
					makeU8Fn,
					readU8Fn,
					startFn,
					takeFn,
					giveFn,
					said,
					budgetMs,
					memoryMib: memoryMib > 0 ? memoryMib : WASM_MEMORY_BOUNDS.defaultMib,
					lineBias,
					usedMs: step.nextUsedMs,
					oomTainted: false,
					disposed: false
				});
				return id;
			} catch (error) {
				if (!sessions.has(id)) {
					cleanupOpening(openOom);
				}
				throw error;
			}
		},

		start: async (id, start, signal) => {
			const session = getSession(id);
			const rawTaken = runSlice(id, session, signal, (stateOf) => {
				let kindHandle: QuickJSHandle | undefined;
				let pathArr: QuickJSHandle | undefined;
				let inputHandle: QuickJSHandle | undefined;
				let ctxHandle: QuickJSHandle | undefined;
				let invHandle: QuickJSHandle | undefined;
				try {
					kindHandle = session.ctx.newString(start.kind);
					pathArr = session.ctx.newArray();
					inputHandle = session.ctx.newString(start.input);
					ctxHandle = session.ctx.newString(start.ctx);
					invHandle = session.ctx.newString(start.invocation);
					for (let i = 0; i < start.path.length; i++) {
						const segment = start.path[i];
						if (segment === undefined) continue;
						const segHandle = session.ctx.newString(segment);
						try {
							session.ctx.setProp(pathArr, i, segHandle);
						} finally {
							disposeHandle(segHandle);
						}
					}
					const res = session.ctx.callFunction(
						session.startFn,
						session.ctx.undefined,
						kindHandle,
						pathArr,
						inputHandle,
						ctxHandle,
						invHandle
					);
					if (res.error !== undefined) {
						const parsed = inspectQuickJsError(session.ctx, res.error);
						const { timedOut, aborted } = stateOf();
						throw buildClassifiedError(session, parsed, timedOut, aborted);
					}
					disposeHandle(res.value);
				} finally {
					disposeHandle(kindHandle);
					disposeHandle(pathArr);
					disposeHandle(inputHandle);
					disposeHandle(ctxHandle);
					disposeHandle(invHandle);
				}
				drainJobs(session, stateOf);
				return extractTaken(session, stateOf);
			});
			return completeTurn(id, session, rawTaken, signal);
		},

		take: async (id, signal) => {
			const session = getSession(id);
			const rawTaken = runSlice(id, session, signal, (stateOf) => {
				drainJobs(session, stateOf);
				return extractTaken(session, stateOf);
			});
			return completeTurn(id, session, rawTaken, signal);
		},

		give: async (id, answers, signal) => {
			const session = getSession(id);
			const rawTaken = runSlice(id, session, signal, (stateOf) => {
				let idsArr: QuickJSHandle | undefined;
				let textsArr: QuickJSHandle | undefined;
				let binsArr: QuickJSHandle | undefined;
				try {
					idsArr = session.ctx.newArray();
					textsArr = session.ctx.newArray();
					binsArr = session.ctx.newArray();
					for (let i = 0; i < answers.ids.length; i++) {
						const numHandle = session.ctx.newNumber(answers.ids[i] ?? 0);
						try {
							session.ctx.setProp(idsArr, i, numHandle);
						} finally {
							disposeHandle(numHandle);
						}
					}
					for (let i = 0; i < answers.texts.length; i++) {
						const textHandle = session.ctx.newString(answers.texts[i] ?? '');
						try {
							session.ctx.setProp(textsArr, i, textHandle);
						} finally {
							disposeHandle(textHandle);
						}
					}
					for (let i = 0; i < answers.bins.length; i++) {
						const row = answers.bins[i] ?? [];
						const rowArr = session.ctx.newArray();
						try {
							for (let j = 0; j < row.length; j++) {
								const bin = row[j];
								if (bin === undefined) continue;
								const made = toGuestUint8ArrayResult(session.ctx, session.makeU8Fn, bin);
								if ('error' in made) {
									const parsed = inspectQuickJsError(session.ctx, made.error);
									const { timedOut, aborted } = stateOf();
									throw buildClassifiedError(session, parsed, timedOut, aborted);
								}
								try {
									session.ctx.setProp(rowArr, j, made.value);
								} finally {
									disposeHandle(made.value);
								}
							}
							session.ctx.setProp(binsArr, i, rowArr);
						} finally {
							disposeHandle(rowArr);
						}
					}
					const res = session.ctx.callFunction(
						session.giveFn,
						session.ctx.undefined,
						idsArr,
						textsArr,
						binsArr
					);
					if (res.error !== undefined) {
						const parsed = inspectQuickJsError(session.ctx, res.error);
						const { timedOut, aborted } = stateOf();
						throw buildClassifiedError(session, parsed, timedOut, aborted);
					}
					disposeHandle(res.value);
				} finally {
					disposeHandle(idsArr);
					disposeHandle(textsArr);
					disposeHandle(binsArr);
				}
				drainJobs(session, stateOf);
				return extractTaken(session, stateOf);
			});
			return completeTurn(id, session, rawTaken, signal);
		},

		close: async (id) => {
			const session = sessions.get(id);
			if (session !== undefined) disposeSession(id, session);
		}
	};
};
