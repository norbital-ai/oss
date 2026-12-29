/// <reference types="node" />
// `node_guests`: a guest runner (`HostPorts.guests`, `GuestIsolatesPort`) as `node:vm` contexts in this process. Each call is one
// synchronous run under `timeout` of what is left of the session's CPU budget, its microtasks drained inside it; the
// thread's CPU around it is the session's. A multi-tenant kernel brings its own isolates (Colony: Bun Worker guest daemon).
// ponytail: a vm context shares this process's heap and is no security boundary: no per-guest memory cap (`memory_mib` is
// not enforced, `memory` never fails) and the guest runs operator-trusted code only. A host serving untrusted tenants
// supplies native isolates.
import { randomUUIDv7 } from 'node:crypto';
import type vm from 'node:vm';
import { Predicate, Schema } from 'effect';
import {
	type GuestProgram,
	GuestTaken,
	HOST_LIMITS,
	type HostFailure,
	type HostPorts
} from '../index.ts';
import {
	asset_hook,
	compile_lowered_script,
	compile_module_script,
	compile_prelude_script,
	console_hook,
	create_guest_realm,
	digest,
	digest_hook,
	is_guest_timeout,
	module_script,
	normalize_guest_taken,
	random_stream,
	type GuestRealm,
	type GuestSaid,
	type ImportDeclaration
} from './guest-hooks.ts';
import { chargeSessionCpu } from './membrane-budget.kernel.ts';
import { wasm_guests } from '../wasm-guests.ts';
import { shouldUseWasmForOpen } from '../wasm-guests.kernel.ts';

type GuestIsolatesPort = HostPorts['guests'];
type GuestSessionOptions = Parameters<GuestIsolatesPort['open']>[1];

/**
 * One kind's compiled scripts by their source text, a bounded LRU that keeps at most `SCRIPTS_CAP` sources alive: an
 * open finds the very string the engine passes again, so it hashes and parses nothing.
 */
const SCRIPTS_CAP = 64;
const cachedCompiler = (compile: (source: string) => vm.Script) => {
	const scripts = new Map<string, vm.Script>();
	return (source: string): vm.Script => {
		const hit = scripts.get(source);
		if (hit !== undefined) {
			scripts.delete(source);
			scripts.set(source, hit);
			return hit;
		}
		const script = compile(source);
		scripts.set(source, script);
		if (scripts.size > SCRIPTS_CAP) {
			const oldest = scripts.keys().next().value;
			if (oldest !== undefined) scripts.delete(oldest);
		}
		return script;
	};
};
const refuseImport = (node: ImportDeclaration): string => {
	throw new Error(`guest.mjs is one module; it imports '${node.source.value}'`);
};
const preludeScript = cachedCompiler(compile_prelude_script);
const moduleScript = cachedCompiler((source) => compile_module_script(source, refuseImport));
const loweredScript = cachedCompiler(compile_lowered_script);

/** A context's throw as a host Error (its own `Error` is another realm's). */
const hostError = (error: unknown) =>
	error instanceof Error
		? error
		: new Error(Predicate.hasProperty(error, 'message') ? String(error.message) : String(error));
/** This thread's CPU since `from`, in nanoseconds. */
const cpuSince = (from: NodeJS.CpuUsage) => {
	const used = process.threadCpuUsage(from);
	return BigInt(used.user + used.system) * 1000n;
};

const failure = (code: 'cpu_budget' | 'interrupted', message: string): HostFailure => ({
	_tag: 'HostFailure',
	code,
	phase: 'guest',
	message
});

/** `node_guests`'s options: each session's CPU budget, a CPU meter, a crossing meter, and WASM routing for `once: true`. */
export type NodeGuestsOptions = {
	/** Each session's CPU budget, its module evaluation included (default `HOST_LIMITS.guestCpuMs`); past it, `cpu_budget`. */
	readonly cpu_ms?: number | undefined;
	/** Every run's CPU, by session. */
	readonly meter?: ((session: string, nanos: bigint) => void) | undefined;
	/** Every wave of `ctx` calls a session sends the host (one round trip), by session: how many calls it carries. */
	readonly crossed?: ((session: string, calls: number) => void) | undefined;
	/** Route `once: true` sessions (e.g. Norbius `run_js`) through the QuickJS-NG WASM sandbox (default `true`). */
	readonly wasm_for_once?: boolean | undefined;
};
type Session = {
	readonly realm: GuestRealm;
	used: bigint;
	readonly said: GuestSaid;
};

/**
 * A host's guest sessions as `node:vm` contexts in this process: fuselage-server's and `fuselage dev`'s runner, and the test
 * kit's. Each call runs under a timeout of what is left of the session's CPU budget. A vm context shares the host's heap
 * and is no security boundary: it caps no guest memory and runs operator-trusted code only; a multi-tenant host brings
 * native isolates.
 */
export const node_guests = (options: NodeGuestsOptions = {}): GuestIsolatesPort => {
	const budget = options.cpu_ms ?? HOST_LIMITS.guestCpuMs,
		limit = BigInt(budget) * 1_000_000n,
		wasmForOnce = options.wasm_for_once ?? true;
	const over = failure('cpu_budget', `the invocation used its ${budget} ms of guest CPU`);
	const sessions = new Map<string, Session>();
	const wasmSessions = new Set<string>();
	let wasmRunner: GuestIsolatesPort | undefined;
	const getWasmRunner = (): GuestIsolatesPort => {
		wasmRunner ??= wasm_guests({
			cpu_ms: budget,
			meter: options.meter,
			crossed: options.crossed,
			lowerModule: (src) => module_script(src, refuseImport),
			digest
		});
		return wasmRunner;
	};
	/**
	 * One run of a session; a failed run ends it. The vm watchdog counts wall time, so a run it stops is billed what
	 * was left of the budget, its own CPU when that is more.
	 */
	const runSession = <A>(
		id: string,
		session: Session,
		signal: AbortSignal,
		work: (session: Session, timeoutMs: number) => A
	): A => {
		const left = limit - session.used,
			from = process.threadCpuUsage();
		const bill = (measured: bigint, timedOut: boolean) => {
			const outcome = chargeSessionCpu(
				Number(session.used),
				Number(limit),
				Number(measured),
				timedOut
			);
			const billed = BigInt(outcome.billedNanos);
			session.used += billed;
			options.meter?.(id, billed);
			return outcome.exhausted;
		};
		try {
			if (signal.aborted) throw failure('interrupted', 'the guest call was aborted');
			const answer = work(session, Number(left) / 1e6);
			if (bill(cpuSince(from), false)) throw over;
			return answer;
		} catch (error) {
			sessions.delete(id);
			if (error === over) throw over;
			bill(cpuSince(from), is_guest_timeout(error));
			throw is_guest_timeout(error)
				? over
				: Predicate.isTagged(error, 'HostFailure')
					? error
					: hostError(error);
		}
	};
	const run = <A>(
		id: string,
		signal: AbortSignal,
		work: (session: Session, timeoutMs: number) => A
	): A => {
		const session = sessions.get(id);
		if (session === undefined) throw new Error('the guest session is closed');
		return runSession(id, session, signal, work);
	};
	/** A turn: its runs, then `take()` (snapshotted inside the VM timeout) and what `$0` said since the last turn. */
	const turn = async (
		id: string,
		signal: AbortSignal,
		invocation?: (realm: GuestRealm, timeoutMs: number) => void
	) => {
		if (invocation !== undefined)
			run(id, signal, (session, timeoutMs) => invocation(session.realm, timeoutMs));
		try {
			const taken = normalize_guest_taken(
				await Schema.decodeUnknownPromise(GuestTaken)(
					run(id, signal, (session, timeoutMs) => session.realm.take(timeoutMs))
				)
			);
			if (taken[1].length > 0) options.crossed?.(id, taken[1].length);
			const session = sessions.get(id);
			const lines = session?.said.lines.splice(0) ?? [],
				dropped = session?.said.dropped ?? 0;
			if (session !== undefined) {
				session.said.dropped = 0;
				session.said.chars = 0;
			}
			return { taken, lines, dropped };
		} catch (error) {
			// A malformed guest answer ends its session just as a failed native slice does.
			sessions.delete(id);
			throw error;
		}
	};
	return {
		open: async (program: GuestProgram, session: GuestSessionOptions, signal: AbortSignal) => {
			if (shouldUseWasmForOpen(session.once === true, wasmForOnce)) {
				const id = await getWasmRunner().open(program, session, signal);
				wasmSessions.add(id);
				return id;
			}
			const id = randomUUIDv7(),
				said: GuestSaid = { lines: [], chars: 0, dropped: 0 };
			const realm = create_guest_realm(preludeScript(session.prelude), [
				console_hook(said),
				random_stream(session.seed),
				digest_hook(),
				asset_hook(program.assets)
			]);
			const module =
				program.script !== undefined ? loweredScript(program.script) : moduleScript(program.source);
			const opening: Session = { realm, used: 0n, said };
			runSession(id, opening, signal, (opened, timeoutMs) => {
				opened.realm.loadModule(module, timeoutMs);
			});
			sessions.set(id, opening);
			return id;
		},
		start: async (id, start, signal) => {
			if (wasmSessions.has(id)) {
				try {
					return await getWasmRunner().start(id, start, signal);
				} catch (error) {
					wasmSessions.delete(id);
					throw error;
				}
			}
			return turn(id, signal, (realm, timeoutMs) =>
				realm.start(timeoutMs, start.kind, start.path, start.input, start.ctx, start.invocation)
			);
		},
		take: async (id, signal) => {
			if (wasmSessions.has(id)) {
				try {
					return await getWasmRunner().take(id, signal);
				} catch (error) {
					wasmSessions.delete(id);
					throw error;
				}
			}
			return turn(id, signal);
		},
		give: async (id, answers, signal) => {
			if (wasmSessions.has(id)) {
				try {
					return await getWasmRunner().give(id, answers, signal);
				} catch (error) {
					wasmSessions.delete(id);
					throw error;
				}
			}
			return turn(id, signal, (realm, timeoutMs) =>
				realm.give(timeoutMs, answers.ids, answers.texts, answers.bins)
			);
		},
		close: async (id) => {
			if (wasmSessions.delete(id)) {
				await getWasmRunner().close(id);
				return;
			}
			sessions.delete(id);
		}
	};
};
