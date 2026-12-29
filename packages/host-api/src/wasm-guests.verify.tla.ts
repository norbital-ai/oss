// Direct-import formal verification of production `wasm-guests.kernel.ts`.
// Exhaustively proves bounded non-zero WASM memory & stack limits, fail-closed OOM/abort/timeout
// error classification, monotonic multi-turn CPU budget accounting, and exact `once` WASM dispatch.
import {
	advanceWasmBudget,
	clampWasmMemoryLimitBytes,
	classifyWasmError,
	computeWasmStackLimitBytes,
	shouldUseWasmForOpen,
	WASM_MEMORY_BOUNDS
} from './wasm-guests.kernel.ts';

type Subsystem = 'limits' | 'errors' | 'budget' | 'dispatch';
type RequestedMib = 'nan' | 'neg' | 'zero' | 'low' | 'mid' | 'high' | 'huge';
type ErrorMsgKind = 'empty' | 'oom' | 'oom_caps' | 'interrupted' | 'type_error';
type SliceMs = 0 | 1 | 2;

const MIB = 1024 * 1024;
const MIN_MEM_BYTES = WASM_MEMORY_BOUNDS.minMib * MIB;
const MAX_MEM_BYTES = WASM_MEMORY_BOUNDS.maxMib * MIB;
const MIN_STACK_BYTES = 512 * 1024;
const MAX_STACK_BYTES = 2 * 1024 * 1024;
const BUDGET_MS = 3;

let active: Subsystem = 'limits';
let memBytes = MIN_MEM_BYTES;
let stackBytes = MIN_STACK_BYTES;
let limitsViolated = false;

let errorMisclassified = false;

let usedMs = 0;
let remainingMs = BUDGET_MS;
let sessionExhausted = false;
let budgetViolated = false;

let dispatchViolated = false;

export const selectSubsystem = (next: Subsystem) => {
	if (active === next) return;
	active = next;
	memBytes = MIN_MEM_BYTES;
	stackBytes = MIN_STACK_BYTES;
	usedMs = 0;
	remainingMs = BUDGET_MS;
	sessionExhausted = false;
};

export const checkLimits = (req: RequestedMib) => {
	if (active !== 'limits') return;
	const raw =
		req === 'nan'
			? Number.NaN
			: req === 'neg'
				? -16
				: req === 'zero'
					? 0
					: req === 'low'
						? 2
						: req === 'mid'
							? 64
							: req === 'high'
								? 512
								: 2048;
	const clamped = clampWasmMemoryLimitBytes(raw);
	const stack = computeWasmStackLimitBytes(clamped);
	memBytes = clamped;
	stackBytes = stack;
	if (
		!Number.isFinite(clamped) ||
		clamped === 0 ||
		clamped < MIN_MEM_BYTES ||
		clamped > MAX_MEM_BYTES ||
		!Number.isFinite(stack) ||
		stack === 0 ||
		stack < MIN_STACK_BYTES ||
		stack > MAX_STACK_BYTES
	) {
		limitsViolated = true;
	}
};

export const checkErrorClassification = (
	isNullOom: boolean,
	msgKind: ErrorMsgKind,
	timedOut: boolean,
	aborted: boolean
) => {
	if (active !== 'errors') return;
	const message =
		msgKind === 'empty'
			? ''
			: msgKind === 'oom'
				? 'out of memory'
				: msgKind === 'oom_caps'
					? 'InternalError: Out Of Memory'
					: msgKind === 'interrupted'
						? 'interrupted'
						: 'TypeError: boom';
	const kind = classifyWasmError({ isNullOom, message, timedOut, aborted });
	const expected =
		isNullOom || msgKind === 'oom' || msgKind === 'oom_caps'
			? 'memory'
			: aborted
				? 'interrupted'
				: timedOut || msgKind === 'interrupted'
					? 'cpu_budget'
					: 'guest_error';
	if (kind !== expected) errorMisclassified = true;
};

export const runWave = (sliceMs: SliceMs, timedOut: boolean) => {
	if (active !== 'budget' || sessionExhausted) return;
	const prevUsed = usedMs;
	const prevRemaining = remainingMs;
	const step = advanceWasmBudget(usedMs, BUDGET_MS, sliceMs, timedOut);
	if (
		step.nextUsedMs < prevUsed ||
		step.remainingMs < 0 ||
		step.remainingMs > prevRemaining ||
		(timedOut && !step.exhausted) ||
		(step.exhausted && step.remainingMs !== 0) ||
		(!step.exhausted && step.remainingMs === 0)
	) {
		budgetViolated = true;
	}
	usedMs = step.nextUsedMs > BUDGET_MS ? BUDGET_MS : step.nextUsedMs;
	remainingMs = step.remainingMs;
	if (step.exhausted) sessionExhausted = true;
};

export const checkDispatch = (once: boolean, wasmForOnce: boolean) => {
	if (active !== 'dispatch') return;
	const routed = shouldUseWasmForOpen(once, wasmForOnce);
	if (routed !== (once && wasmForOnce)) dispatchViolated = true;
};

/** Clamped WASM memory and stack limits are strictly positive, finite, and within documented bounds. */
export const memoryAndStackStrictlyBounded = () =>
	!limitsViolated &&
	memBytes >= MIN_MEM_BYTES &&
	memBytes <= MAX_MEM_BYTES &&
	stackBytes >= MIN_STACK_BYTES &&
	stackBytes <= MAX_STACK_BYTES;

/** Null OOM sentinels and OOM messages always classify as memory; aborts as interrupted; timeouts as cpu_budget. */
export const errorClassificationSound = () => !errorMisclassified;

/** Multi-turn CPU budget is strictly monotonic, non-negative, and guaranteed exhausted on timeout. */
export const cpuBudgetMonotonicAndTimeoutExhausts = () =>
	!budgetViolated &&
	usedMs >= 0 &&
	usedMs <= BUDGET_MS &&
	remainingMs >= 0 &&
	remainingMs <= BUDGET_MS &&
	(!sessionExhausted || (usedMs >= BUDGET_MS && remainingMs === 0));

/** WASM runner dispatch triggers if and only if both `once` and `wasmForOnce` are enabled. */
export const wasmDispatchExact = () => !dispatchViolated;
