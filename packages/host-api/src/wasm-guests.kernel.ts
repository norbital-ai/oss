// Pure zero-dependency QuickJS-NG WebAssembly guest sandbox kernel:
// memory & stack limit clamping, error classification, multi-turn CPU budget accounting,
// and `once: true` WASM dispatch policy.
// Directly imported by `wasm-guests.ts`, `node/guests.ts`, and `wasm-guests.verify.tla.ts`.

/** Bounded WebAssembly linear memory limits for a QuickJS-NG guest runtime, in MiB. */
export const WASM_MEMORY_BOUNDS = { minMib: 4, maxMib: 512, defaultMib: 64 } as const;

const MIB_BYTES = 1024 * 1024;
const MIN_STACK_BYTES = 512 * 1024;
const MAX_STACK_BYTES = 2 * 1024 * 1024;

export type WasmErrorKind = 'interrupted' | 'cpu_budget' | 'memory' | 'guest_error';

export type WasmErrorInput = Readonly<{
	readonly isNullOom: boolean;
	readonly message: string;
	readonly timedOut: boolean;
	readonly aborted: boolean;
}>;

export type WasmBudgetStep = Readonly<{
	readonly nextUsedMs: number;
	readonly remainingMs: number;
	readonly exhausted: boolean;
}>;

/**
 * Clamps a requested guest heap limit (in MiB) strictly to `[4 MiB, 512 MiB]` in bytes.
 * Never returns `0` (unlimited in QuickJS) or `NaN`.
 */
export const clampWasmMemoryLimitBytes = (memoryMib: number): number => {
	const effectiveMib = Number.isNaN(memoryMib)
		? WASM_MEMORY_BOUNDS.defaultMib
		: Math.min(WASM_MEMORY_BOUNDS.maxMib, Math.max(WASM_MEMORY_BOUNDS.minMib, memoryMib));
	return Math.floor(effectiveMib * MIB_BYTES);
};

/**
 * Computes a bounded QuickJS C/JS stack size in bytes: `min(2 MiB, floor(memoryBytes / 8))`,
 * floored at `512 KiB` and never `0` (unlimited).
 */
export const computeWasmStackLimitBytes = (memoryBytes: number): number => {
	if (!Number.isFinite(memoryBytes) || memoryBytes <= 0) return MIN_STACK_BYTES;
	const eighth = Math.floor(memoryBytes / 8);
	return Math.max(MIN_STACK_BYTES, Math.min(MAX_STACK_BYTES, eighth));
};

/**
 * Classifies a QuickJS-NG execution error into host failure categories:
 * - QuickJS's `null` OOM sentinel and `'out of memory'` messages ALWAYS map to `'memory'`.
 * - Caller abort maps to `'interrupted'`.
 * - Interrupt-handler deadline exhaustion or `'interrupted'` maps to `'cpu_budget'`.
 * - All other errors map to `'guest_error'`.
 */
export const classifyWasmError = (input: WasmErrorInput): WasmErrorKind => {
	if (input.isNullOom) return 'memory';
	const lower = input.message.toLowerCase();
	if (lower.includes('out of memory')) return 'memory';
	if (input.aborted) return 'interrupted';
	if (input.timedOut || lower.includes('interrupted')) return 'cpu_budget';
	return 'guest_error';
};

/**
 * Advances monotonic CPU budget accounting across multi-turn `open`/`start`/`take`/`give` waves.
 * Any slice that trips the interrupt deadline exhausts the remaining budget immediately.
 */
export const advanceWasmBudget = (
	usedMs: number,
	budgetMs: number,
	sliceMs: number,
	timedOut: boolean
): WasmBudgetStep => {
	const safeBudget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 0;
	const safeUsed = Number.isFinite(usedMs) && usedMs > 0 ? usedMs : 0;
	const safeSlice = Number.isFinite(sliceMs) && sliceMs > 0 ? sliceMs : 0;
	const candidate = safeUsed + safeSlice;
	const nextUsedMs = timedOut && candidate < safeBudget ? safeBudget : candidate;
	const remainingMs = Math.max(0, safeBudget - nextUsedMs);
	const exhausted = timedOut || nextUsedMs >= safeBudget;
	return { nextUsedMs, remainingMs, exhausted };
};

/** Decides whether `node_guests.open` routes a session to QuickJS-NG WebAssembly (`once: true`). */
export const shouldUseWasmForOpen = (once: boolean, wasmForOnce: boolean): boolean =>
	once && wasmForOnce;
