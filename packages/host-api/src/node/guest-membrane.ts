/// <reference types="node" />
// Zero-parser guest membrane shared by every guest runner (`node_guests`, Colony's `guest-worker.ts`, and `fuselage check`).
// Kept free of `rolldown/utils` and runtime `effect` imports so isolated Bun Workers executing pre-lowered `guest.script.js`
// start without loading native parser bindings.
import { Buffer } from 'node:buffer';
import { createCipheriv, createHash } from 'node:crypto';
import { types } from 'node:util';
import vm from 'node:vm';
import type { GuestProgram, GuestTaken } from '../index.ts';
import {
	admitConsoleLine,
	chargeCrossingNode,
	chargeDigestBytes,
	chargeRandomBytes,
	enterCrossingDepth,
	GUEST_CONSOLE,
	GUEST_CRYPTO,
	MEMBRANE_CROSSING,
	type CrossingBudgetState
} from './membrane-budget.kernel.ts';

export { GUEST_CONSOLE, GUEST_CRYPTO };

/** The prelude's `$3`: a `?bytes` import's bytes by sha256, or undefined (the guest then throws naming the sha). */
export const asset_hook =
	(assets: GuestProgram['assets']) =>
	(sha: unknown): Uint8Array | undefined =>
		assets !== undefined && typeof sha === 'string' && Object.hasOwn(assets, sha)
			? assets[sha]
			: undefined;

/** A session's console lines since its last turn; the runner resets `chars` and `dropped` with each turn it reads. */
export type GuestSaid = {
	readonly lines: [level: string, line: string][];
	chars: number;
	dropped: number;
};
/**
 * The prelude's `$0`, host side. The guest's own clip is guest code it can replace, so the bound is here: only strings
 * are kept (never a guest object's `toString`), each clipped to its share before the host keeps it.
 */
export const console_hook =
	(said: GuestSaid) =>
	(level: unknown, line: unknown): void => {
		const outcome = admitConsoleLine(
			{ lineCount: said.lines.length, chars: said.chars, dropped: said.dropped },
			level,
			line,
			GUEST_CONSOLE
		);
		said.chars = outcome.next.chars;
		said.dropped = outcome.next.dropped;
		if (outcome.kind === 'keep') {
			said.lines.push([outcome.level, outcome.line]);
		}
	};

const DIGESTS: { readonly [name: string]: string } = {
	'SHA-1': 'sha1',
	'SHA-256': 'sha256',
	'SHA-384': 'sha384',
	'SHA-512': 'sha512'
};

/** `crypto.subtle.digest`'s host half, capped per call so a guest cannot stall the host event loop. */
export function digest(name: unknown, bytes: unknown): Uint8Array {
	const algorithm = DIGESTS[String(name).toUpperCase()];
	if (algorithm === undefined || !(bytes instanceof Uint8Array))
		throw new Error(`digest supports ${Object.keys(DIGESTS).join(', ')}`);
	const charged = chargeDigestBytes(
		0,
		bytes.byteLength,
		GUEST_CRYPTO.maxDigestBytes,
		GUEST_CRYPTO.maxDigestBytes
	);
	if (!charged.ok)
		throw new Error(`digest takes at most ${GUEST_CRYPTO.maxDigestBytes} bytes per call`);
	return new Uint8Array(createHash(algorithm).update(bytes).digest());
}

/** Stateful `crypto.subtle.digest` hook with a per-invocation cumulative byte ceiling. */
export function digest_hook(
	maxBytes: number = GUEST_CRYPTO.maxSessionDigestBytes
): (name: unknown, bytes: unknown) => Uint8Array {
	let used = 0;
	return (name, bytes) => {
		const algorithm = DIGESTS[String(name).toUpperCase()];
		if (algorithm === undefined || !(bytes instanceof Uint8Array))
			throw new Error(`digest supports ${Object.keys(DIGESTS).join(', ')}`);
		const charged = chargeDigestBytes(
			used,
			bytes.byteLength,
			GUEST_CRYPTO.maxDigestBytes,
			maxBytes
		);
		if (!charged.ok) {
			if (charged.reason === 'call_limit')
				throw new Error(`digest takes at most ${GUEST_CRYPTO.maxDigestBytes} bytes per call`);
			throw new Error(`digest exceeded the invocation limit of ${maxBytes} bytes`);
		}
		used = charged.nextUsed;
		return new Uint8Array(createHash(algorithm).update(bytes).digest());
	};
}

/** The invocation's deterministic entropy stream (AES-256-CTR keyed by `sha256(seed)`), capped per invocation. */
export function random_stream(
	seed: string,
	maxBytes: number = GUEST_CRYPTO.maxSessionRandomBytes
): (n: unknown) => Uint8Array {
	const key = createHash('sha256').update(seed).digest();
	const cipher = createCipheriv('aes-256-ctr', key, Buffer.alloc(16));
	let used = 0;
	return (n) => {
		const charged = chargeRandomBytes(used, n, GUEST_CRYPTO.maxRandomCallBytes, maxBytes);
		if (!charged.ok) {
			if (charged.reason === 'call_limit') throw new Error('random takes 0 to 65536 bytes');
			throw new Error(`random exceeded the invocation limit of ${maxBytes} bytes`);
		}
		used = charged.nextUsed;
		if (typeof n !== 'number' || n === 0) return new Uint8Array(0);
		return new Uint8Array(cipher.update(Buffer.alloc(n)));
	};
}

/** The prelude's hooks as the host serves them (`GuestSessionOptions.prelude`). */
export type GuestHooks = readonly [
	say: (level: unknown, line: unknown) => void,
	random: (n: unknown) => Uint8Array,
	digest: (name: unknown, bytes: unknown) => Uint8Array,
	asset: (sha: unknown) => Uint8Array | undefined
];

// ── Hardened shared `node:vm` realm membrane (`node_guests` and Colony's `guest-worker.ts`) ──

type GuestFn = (...args: readonly unknown[]) => unknown;
type HostCallOutcome = readonly [ok: true, value: unknown] | readonly [ok: false, message: string];

/** Guest-realm membrane primitives captured before any prelude or tenant code executes. */
export type GuestBootstrap = {
	readonly copy: GuestFn;
	readonly wrapBridge: GuestFn;
	readonly wrapDigestBridge: GuestFn;
	readonly makeTypeError: GuestFn;
	readonly arm: GuestFn;
	readonly disarm: GuestFn;
	readonly takeResult: GuestFn;
};

/** The guest prelude's turn API (`start`, `take`, `give`). */
export type GuestPrelude = {
	readonly start: GuestFn;
	readonly take: GuestFn;
	readonly give: GuestFn;
};

/** An initialized, realm-isolated `node:vm` guest context plus its hardened turn helpers. */
export type GuestRealm = {
	readonly context: vm.Context;
	readonly bootstrap: GuestBootstrap;
	readonly api: GuestPrelude;
	/** Runs a prelude turn with all host arguments copied across the membrane and guest errors captured under timeout. */
	readonly call: (
		timeoutMs: number,
		target: GuestFn,
		args: readonly unknown[],
		cloneOutput?: boolean
	) => unknown;
	/** Starts a guest body, copying `path` into the guest realm. */
	readonly start: (
		timeoutMs: number,
		kind: string,
		path: readonly string[],
		input: string,
		ctx: string,
		invocation: string
	) => void;
	/** Drains pending calls/state, snapshotting the tuple under the VM timeout so the host never reads untrusted getters. */
	readonly take: (timeoutMs: number) => unknown;
	/** Delivers crossing answers, deep-copying `ids`, `texts`, and every `$bin` `Uint8Array` into the guest realm. */
	readonly give: (
		timeoutMs: number,
		ids: readonly number[],
		texts: readonly string[],
		bins: readonly (readonly Uint8Array[])[]
	) => void;
	/** Evaluates a compiled guest module script inside this context under timeout and binds `__fuselageGuest`. */
	readonly loadModule: (script: vm.Script, timeoutMs: number) => void;
};

let activeBootstrap: GuestBootstrap | undefined;

/** Rejects dynamic `import()` inside any guest `vm.Script` with a guest-realm `TypeError` (zero host `Function` leak). */
const refuseDynamicImport = (): never => {
	const err = activeBootstrap?.makeTypeError('dynamic import() is not allowed in guest code');
	if (err !== undefined) throw err;
	throw new TypeError('dynamic import() is not allowed in guest code');
};

// `@types/node` types `importModuleDynamically` as returning a `Module`; throwing synchronously is the documented refusal path.
const scriptOptions = (filename: string, lineOffset?: number): vm.ScriptOptions => ({
	filename,
	...(lineOffset === undefined ? {} : { lineOffset }),
	importModuleDynamically: refuseDynamicImport
});

/**
 * Guest-realm membrane bootstrap evaluated before any prelude or guest code runs:
 * - Captures pristine guest intrinsics (including `%TypedArray%.prototype` slot getters so guest own-property
 *   `byteLength` getters cannot bypass `maxDigestBytes` via TOCTOU).
 * - Deep-copies host return values and `start`/`give` inputs into guest-realm objects/typed arrays and rethrows
 *   host failures as guest-realm `Error` instances.
 * - Executes turns and optional output snapshotting inside the VM timeout, converting thrown guest errors to
 *   plain strings before leaving the VM so untrusted getters cannot spin on the host event loop.
 */
const BOOTSTRAP = new vm.Script(
	`(function () {
	'use strict';
	const _Error = Error;
	const _TypeError = TypeError;
	const _Array = Array;
	const _Uint8Array = Uint8Array;
	const _isArray = Array.isArray;
	const _isView = ArrayBuffer.isView;
	const _set = Uint8Array.prototype.set;
	const _slice = Uint8Array.prototype.slice;
	const _apply = Reflect.apply;
	const _defineProperty = Object.defineProperty;
	const _getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
	const _getPrototypeOf = Object.getPrototypeOf;
	const _create = Object.create;
	const _setPrototypeOf = Object.setPrototypeOf;
	const _keys = Object.keys;
	const _symbolFor = Symbol.for;
	const _symToStringTag = Symbol.toStringTag;
	const _String = String;
	const _typedArrayProto = _getPrototypeOf(_Uint8Array.prototype);
	const _getTypedArrayTag = _getOwnPropertyDescriptor(_typedArrayProto, _symToStringTag).get;
	const _getByteLength = _getOwnPropertyDescriptor(_typedArrayProto, 'byteLength').get;
	const _getByteOffset = _getOwnPropertyDescriptor(_typedArrayProto, 'byteOffset').get;
	const _getBuffer = _getOwnPropertyDescriptor(_typedArrayProto, 'buffer').get;

	function _desc(value) {
		const d = _create(null);
		d.value = value;
		d.enumerable = true;
		d.writable = true;
		d.configurable = true;
		return d;
	}

	function _isUint8Array(v) {
		return v !== null && typeof v === 'object' && _apply(_getTypedArrayTag, v, []) === 'Uint8Array';
	}

	function copy(v) {
		if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return v;
		if (_isArray(v)) {
			const len = v.length;
			const out = new _Array(len);
			for (let i = 0; i < len; i++) _defineProperty(out, i, _desc(copy(v[i])));
			return out;
		}
		if (_isView(v)) {
			const out = new _Uint8Array(v.byteLength);
			const args = _create(null);
			args.length = 1;
			args[0] = new _Uint8Array(v.buffer, v.byteOffset, v.byteLength);
			_apply(_set, out, args);
			return out;
		}
		if (typeof v === 'function') return undefined;
		const out = {};
		const keys = _keys(v);
		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			_defineProperty(out, k, _desc(copy(v[k])));
		}
		return out;
	}

	function snapshotToHost(v) {
		if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return v;
		if (_isArray(v)) {
			const len = v.length;
			const out = _create(null);
			out.tag = 'array';
			out.length = len;
			for (let i = 0; i < len; i++) _defineProperty(out, i, _desc(snapshotToHost(v[i])));
			return out;
		}
		if (_isUint8Array(v)) {
			const len = _apply(_getByteLength, v, []);
			const off = _apply(_getByteOffset, v, []);
			const buf = _apply(_getBuffer, v, []);
			const safeCopy = _apply(_slice, new _Uint8Array(buf, off, len), []);
			_setPrototypeOf(safeCopy, null);
			const out = _create(null);
			out.tag = 'bytes';
			out.bytes = safeCopy;
			out.length = len;
			return out;
		}
		return undefined;
	}

	function wrapBridge(hostCall) {
		return function () {
			const outcome = _apply(hostCall, undefined, arguments);
			if (!outcome[0]) throw new _Error(outcome[1]);
			const value = outcome[1];
			if (
				value !== null &&
				(typeof value === 'object' || typeof value === 'function') &&
				typeof value.then === 'function'
			) {
				throw new _TypeError('host bridge cannot return a Promise across the membrane');
			}
			return copy(value);
		};
	}

	function wrapDigestBridge(hostCall, maxBytes) {
		return function (name, bytes) {
			if (typeof name !== 'string' || !_isUint8Array(bytes)) {
				throw new _Error('digest supports SHA-1, SHA-256, SHA-384, SHA-512');
			}
			const len = _apply(_getByteLength, bytes, []);
			if (len > maxBytes) {
				throw new _Error('digest takes at most ' + maxBytes + ' bytes per call');
			}
			const off = _apply(_getByteOffset, bytes, []);
			const buf = _apply(_getBuffer, bytes, []);
			const safeCopy = _apply(_slice, new _Uint8Array(buf, off, len), []);
			_setPrototypeOf(safeCopy, null);
			const callArgs = _create(null);
			callArgs.length = 2;
			callArgs[0] = name;
			callArgs[1] = safeCopy;
			const outcome = _apply(hostCall, undefined, callArgs);
			if (!outcome[0]) throw new _Error(outcome[1]);
			return copy(outcome[1]);
		};
	}

	function makeTypeError(message) {
		return new _TypeError(_String(message));
	}

	function safeMessage(err) {
		try {
			if (typeof err === 'string') return err;
			if (err !== null && typeof err === 'object') {
				const msg = err.message;
				if (typeof msg === 'string') return msg;
			}
			return _String(err);
		} catch {
			return 'guest error';
		}
	}

	function makeState(tag) {
		const next = _create(null);
		next.tag = tag;
		return next;
	}
	let state = makeState('idle');
	function runTurn() {
		if (state.tag !== 'armed') return;
		const fn = state.fn;
		const rawArgs = state.args;
		const cloneOutput = state.cloneOutput;
		const copyArgs = state.copyArgs;
		state = makeState('idle');
		try {
			const args = copyArgs ? copy(rawArgs) : rawArgs;
			const raw = _apply(fn, undefined, args);
			const done = makeState('done');
			done.value = cloneOutput ? snapshotToHost(raw) : raw;
			state = done;
		} catch (err) {
			const failed = makeState('error');
			failed.message = safeMessage(err);
			state = failed;
		}
	}
	_defineProperty(globalThis, _symbolFor('norbital.fuselage.turn'), {
		value: runTurn,
		writable: false,
		enumerable: false,
		configurable: false
	});

	return {
		copy,
		wrapBridge,
		wrapDigestBridge,
		makeTypeError,
		arm(fn, args, cloneOutput, copyArgs) {
			const armed = makeState('armed');
			armed.fn = fn;
			armed.args = args;
			armed.cloneOutput = !!cloneOutput;
			armed.copyArgs = !!copyArgs;
			state = armed;
		},
		disarm() {
			state = makeState('idle');
		},
		takeResult() {
			const current = state;
			state = makeState('idle');
			const result = _create(null);
			result.tag = current.tag;
			result.value = current.tag === 'done' ? current.value : undefined;
			result.message = current.tag === 'error' ? current.message : undefined;
			return result;
		}
	};
})()`,
	scriptOptions('fuselage:bootstrap')
);

const RUN = new vm.Script(
	"globalThis[Symbol.for('norbital.fuselage.turn')]()",
	scriptOptions('fuselage:turn')
);

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';
const isGuestFn = (v: unknown): v is GuestFn => typeof v === 'function';
const isBootstrap = (v: unknown): v is GuestBootstrap =>
	isRecord(v) &&
	isGuestFn(v['copy']) &&
	isGuestFn(v['wrapBridge']) &&
	isGuestFn(v['wrapDigestBridge']) &&
	isGuestFn(v['makeTypeError']) &&
	isGuestFn(v['arm']) &&
	isGuestFn(v['disarm']) &&
	isGuestFn(v['takeResult']);
const isPrelude = (v: unknown): v is GuestPrelude =>
	isRecord(v) && isGuestFn(v['start']) && isGuestFn(v['take']) && isGuestFn(v['give']);

/** Wraps a host callback so thrown host errors cross the membrane only as primitive strings. */
export const safe_host_call =
	(fn: (...args: readonly unknown[]) => unknown) =>
	(...args: readonly unknown[]): HostCallOutcome => {
		try {
			return [true, fn(...args)];
		} catch (error) {
			const message =
				error instanceof Error
					? error.message
					: isRecord(error) && 'message' in error
						? String(error['message'])
						: String(error);
			return [false, message];
		}
	};

/** True when a `node:vm` invocation stopped due to `ERR_SCRIPT_EXECUTION_TIMEOUT`. */
export const is_guest_timeout = (error: unknown): boolean =>
	isRecord(error) && error['code'] === 'ERR_SCRIPT_EXECUTION_TIMEOUT';

/** Compiles a `vm.Script` with guest `lineOffset: -1` and dynamic-import refusal wired to the active realm. */
export const compile_guest_script = (filename: string, code: string): vm.Script =>
	new vm.Script(code, scriptOptions(filename, -1));

/** Compiles the guest prelude factory script with dynamic-import refusal. */
export const compile_prelude_script = (prelude: string): vm.Script =>
	compile_guest_script('fuselage:prelude', `(function ($0, $1, $2, $3) {\n${prelude}\n})`);

/** Compiles a pre-lowered guest module script (`guest.script.js`) directly into a `vm.Script` without `parseSync`. */
export const compile_lowered_script = (script: string): vm.Script =>
	compile_guest_script('guest.mjs', script);

const hostTypedArrayProto: unknown = Object.getPrototypeOf(Uint8Array.prototype);
const hostByteLengthGet = isRecord(hostTypedArrayProto)
	? Object.getOwnPropertyDescriptor(hostTypedArrayProto, 'byteLength')?.get
	: undefined;

const safeUint8ByteLength = (bytes: Uint8Array): number => {
	if (hostByteLengthGet === undefined) throw new Error('TypedArray byteLength getter unavailable');
	const len: unknown = Reflect.apply(hostByteLengthGet, bytes, []);
	if (typeof len !== 'number') throw new Error('invalid Uint8Array byteLength');
	return len;
};

const copyToHost = (
	v: unknown,
	depth = 0,
	budget: { state: CrossingBudgetState } = { state: { handles: 0, binaryBytes: 0 } }
): unknown => {
	if (
		v === null ||
		v === undefined ||
		typeof v === 'boolean' ||
		typeof v === 'number' ||
		typeof v === 'string'
	)
		return v;
	if (!isRecord(v) || Object.getPrototypeOf(v) !== null) return undefined;
	if (v['tag'] === 'array' && typeof v['length'] === 'number') {
		const nextDepth = enterCrossingDepth(depth, MEMBRANE_CROSSING.maxDepth);
		if (!nextDepth.ok) throw new Error('guest crossing exceeded maximum depth');
		const charged = chargeCrossingNode(budget.state, 0, MEMBRANE_CROSSING);
		if (!charged.ok) throw new Error('guest crossing exceeded handle budget');
		budget.state = charged.next;
		const len = v['length'];
		const out: unknown[] = new Array(len);
		for (let i = 0; i < len; i++) out[i] = copyToHost(v[String(i)], nextDepth.nextDepth, budget);
		return out;
	}
	if (v['tag'] === 'bytes' && types.isUint8Array(v['bytes'])) {
		const raw = v['bytes'];
		const len = safeUint8ByteLength(raw);
		const charged = chargeCrossingNode(budget.state, len, MEMBRANE_CROSSING);
		if (!charged.ok) throw new Error('guest crossing exceeded binary budget');
		budget.state = charged.next;
		const out = new Uint8Array(len);
		out.set(raw);
		return out;
	}
	return undefined;
};

/**
 * Creates a hardened `DONT_CONTEXTIFY` `node:vm` context, installs the membrane bootstrap, and evaluates
 * `preludeScript` with membrane-wrapped host hooks. Shared by `node_guests` and Colony's `guest-worker.ts`.
 */
export const create_guest_realm = (
	preludeScript: vm.Script,
	hooks: GuestHooks,
	timeoutMs?: number
): GuestRealm => {
	const context = vm.createContext(vm.constants.DONT_CONTEXTIFY, {
		microtaskMode: 'afterEvaluate'
	});
	const runOpts =
		timeoutMs === undefined ? undefined : { timeout: Math.max(1, Math.ceil(timeoutMs)) };
	const bootRaw: unknown = BOOTSTRAP.runInContext(context, runOpts);
	if (!isBootstrap(bootRaw)) throw new Error('guest bootstrap failed');
	const bootstrap = bootRaw;
	const [say, random, digestOf, asset] = hooks;

	const runWithBootstrap = <T>(fn: () => T): T => {
		const prev = activeBootstrap;
		activeBootstrap = bootstrap;
		try {
			return fn();
		} finally {
			activeBootstrap = prev;
		}
	};

	const factoryRaw: unknown = runWithBootstrap(() => preludeScript.runInContext(context, runOpts));
	if (!isGuestFn(factoryRaw)) throw new Error('the prelude did not compile to a function');

	const apiRaw: unknown = runWithBootstrap(() =>
		factoryRaw(
			bootstrap.wrapBridge(safe_host_call((level: unknown, line: unknown) => say(level, line))),
			bootstrap.wrapBridge(safe_host_call((n: unknown) => random(n))),
			bootstrap.wrapDigestBridge(
				safe_host_call((name: unknown, bytes: unknown) => {
					if (typeof name !== 'string' || !types.isUint8Array(bytes))
						throw new Error('digest supports SHA-1, SHA-256, SHA-384, SHA-512');
					const len = safeUint8ByteLength(bytes);
					if (len > GUEST_CRYPTO.maxDigestBytes)
						throw new Error(`digest takes at most ${GUEST_CRYPTO.maxDigestBytes} bytes per call`);
					const hostBytes = new Uint8Array(len);
					hostBytes.set(bytes);
					return digestOf(name, hostBytes);
				}),
				GUEST_CRYPTO.maxDigestBytes
			),
			bootstrap.wrapBridge(safe_host_call((sha: unknown) => asset(sha)))
		)
	);
	if (!isPrelude(apiRaw)) throw new Error('the prelude did not return its hooks');
	const api = apiRaw;

	const call: GuestRealm['call'] = (turnTimeoutMs, target, args, cloneOutput = false) => {
		bootstrap.arm(target, args, cloneOutput, true);
		try {
			runWithBootstrap(() =>
				RUN.runInContext(context, { timeout: Math.max(1, Math.ceil(turnTimeoutMs)) })
			);
			const resultRaw: unknown = bootstrap.takeResult();
			if (!isRecord(resultRaw) || typeof resultRaw['tag'] !== 'string')
				throw new Error('the guest slice did not complete');
			if (resultRaw['tag'] === 'error') {
				throw new Error(
					typeof resultRaw['message'] === 'string' ? resultRaw['message'] : 'guest error'
				);
			}
			if (resultRaw['tag'] !== 'done') throw new Error('the guest slice did not complete');
			return resultRaw['value'];
		} finally {
			bootstrap.disarm();
		}
	};

	return {
		context,
		bootstrap,
		api,
		call,
		start(turnTimeoutMs, kind, path, input, ctx, invocation) {
			call(turnTimeoutMs, api.start, [kind, [...path], input, ctx, invocation]);
		},
		take(turnTimeoutMs) {
			return copyToHost(call(turnTimeoutMs, api.take, [], true));
		},
		give(turnTimeoutMs, ids, texts, bins) {
			call(turnTimeoutMs, api.give, [[...ids], [...texts], bins.map((each) => [...each])]);
		},
		loadModule(script, turnTimeoutMs) {
			const exported: unknown = runWithBootstrap(() =>
				script.runInContext(context, { timeout: Math.max(1, Math.ceil(turnTimeoutMs)) })
			);
			Reflect.defineProperty(context, '__fuselageGuest', {
				value: exported,
				writable: true,
				enumerable: true,
				configurable: true
			});
		}
	};
};

let cachedGuestLineBias: number | undefined;
const guestLineBias = (): number => {
	if (cachedGuestLineBias !== undefined) return cachedGuestLineBias;
	const probe: unknown = new vm.Script('\nnew Error().stack', {
		filename: 'fuselage:line-probe',
		lineOffset: -1
	}).runInNewContext({});
	const match = typeof probe === 'string' ? /fuselage:line-probe:(\d+)/.exec(probe) : null;
	cachedGuestLineBias = match === null ? 0 : Math.max(0, Number(match[1]) - 1);
	return cachedGuestLineBias;
};

/** Adjusts `guest.mjs:<line>` references when `node:vm` clamps negative `lineOffset` (e.g. JSC clamps `-1` to `0`). */
export const normalize_guest_stack = (text: string): string => {
	const bias = guestLineBias();
	if (bias === 0 || !text.includes('guest.mjs:')) return text;
	return text.replace(
		/\bguest\.mjs:(\d+)(?::(\d+))?/g,
		(_all, line: string, col: string | undefined) =>
			`guest.mjs:${Math.max(1, Number(line) - bias)}${col === undefined ? '' : `:${col}`}`
	);
};

/** Normalizes `guest.mjs` line numbers on error stacks and call sites in a `node:vm` `GuestTaken` turn. */
export const normalize_guest_taken = (taken: GuestTaken): GuestTaken => {
	if (guestLineBias() === 0) return taken;
	const [final, calls, bins, ranTimer] = taken;
	const nextFinal =
		final !== null && final[0] === 'error'
			? final.length === 5
				? ([final[0], final[1], final[2], normalize_guest_stack(final[3]), final[4]] as const)
				: ([final[0], final[1], final[2], normalize_guest_stack(final[3])] as const)
			: final;
	const nextCalls = calls.map(
		([member, args, site, id]) => [member, args, normalize_guest_stack(site), id] as const
	);
	return [nextFinal, nextCalls, bins, ranTimer];
};
