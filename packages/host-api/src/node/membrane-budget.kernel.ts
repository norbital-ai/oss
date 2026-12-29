// Pure zero-dependency guest membrane accounting kernel: console caps, crypto byte budgets,
// host-crossing depth/handle/binary limits, and session CPU watchdog billing.
// Directly imported by `guest-membrane.ts`, `guests.ts`, and `membrane-budget.verify.tla.ts`.

/** What one guest turn keeps of its console: lines, characters per line and in all; past them, lines are counted. */
export const GUEST_CONSOLE = { lines: 200, lineChars: 8000, chars: 256 * 1024 } as const;

/** Host-side caps on synchronous guest crypto hooks so an isolate cannot stall the host event loop. */
export const GUEST_CRYPTO = {
	maxDigestBytes: 4 * 1024 * 1024,
	maxSessionDigestBytes: 16 * 1024 * 1024,
	maxRandomCallBytes: 65_536,
	maxSessionRandomBytes: 1024 * 1024
} as const;

/** Host-side caps enforced when copying a guest crossing snapshot back to the host. */
export const MEMBRANE_CROSSING = {
	maxDepth: 64,
	maxHandles: 100_000,
	maxBinaryBytes: 256 * 1024 * 1024
} as const;

export type ConsoleBudgetState = Readonly<{
	readonly lineCount: number;
	readonly chars: number;
	readonly dropped: number;
}>;

export type ConsoleBudgetLimits = Readonly<{
	readonly lines: number;
	readonly lineChars: number;
	readonly chars: number;
}>;

export type ConsoleAdmitOutcome =
	| Readonly<{
			readonly kind: 'keep';
			readonly level: string;
			readonly line: string;
			readonly next: ConsoleBudgetState;
	  }>
	| Readonly<{
			readonly kind: 'drop';
			readonly next: ConsoleBudgetState;
	  }>;

export type ByteChargeOutcome =
	| Readonly<{ readonly ok: true; readonly nextUsed: number }>
	| Readonly<{ readonly ok: false; readonly reason: 'invalid' | 'call_limit' | 'session_limit' }>;

export type CrossingBudgetState = Readonly<{
	readonly handles: number;
	readonly binaryBytes: number;
}>;

export type CrossingBudgetLimits = Readonly<{
	readonly maxHandles: number;
	readonly maxBinaryBytes: number;
}>;

export type CrossingDepthOutcome =
	| Readonly<{ readonly ok: true; readonly nextDepth: number }>
	| Readonly<{ readonly ok: false; readonly reason: 'depth_limit' }>;

export type CrossingNodeOutcome =
	| Readonly<{ readonly ok: true; readonly next: CrossingBudgetState }>
	| Readonly<{ readonly ok: false; readonly reason: 'invalid' | 'handle_limit' | 'binary_limit' }>;

export type SessionCpuBilling = Readonly<{
	readonly billedNanos: number;
	readonly nextUsedNanos: number;
	readonly exhausted: boolean;
}>;

/** Decides whether one guest console entry is kept (clipped to remaining budget) or dropped. */
export const admitConsoleLine = (
	state: ConsoleBudgetState,
	level: unknown,
	line: unknown,
	limits: ConsoleBudgetLimits = GUEST_CONSOLE
): ConsoleAdmitOutcome => {
	if (
		typeof level !== 'string' ||
		typeof line !== 'string' ||
		state.lineCount >= limits.lines ||
		state.chars >= limits.chars
	) {
		return {
			kind: 'drop',
			next: { lineCount: state.lineCount, chars: state.chars, dropped: state.dropped + 1 }
		};
	}
	const remaining = limits.chars - state.chars;
	const kept = line.slice(0, Math.min(limits.lineChars, remaining));
	return {
		kind: 'keep',
		level: level.slice(0, 16),
		line: kept,
		next: {
			lineCount: state.lineCount + 1,
			chars: state.chars + kept.length,
			dropped: state.dropped
		}
	};
};

/** Checks per-call and per-invocation cumulative digest byte budgets without advancing `usedBytes` on failure. */
export const chargeDigestBytes = (
	usedBytes: number,
	callBytes: number,
	maxCallBytes: number,
	maxSessionBytes: number
): ByteChargeOutcome => {
	if (!Number.isInteger(callBytes) || callBytes < 0 || usedBytes < 0)
		return { ok: false, reason: 'invalid' };
	if (callBytes > maxCallBytes) return { ok: false, reason: 'call_limit' };
	const nextUsed = usedBytes + callBytes;
	if (nextUsed > maxSessionBytes) return { ok: false, reason: 'session_limit' };
	return { ok: true, nextUsed };
};

/** Checks per-call and per-invocation cumulative random byte budgets without advancing `usedBytes` on failure. */
export const chargeRandomBytes = (
	usedBytes: number,
	callBytes: unknown,
	maxCallBytes: number,
	maxSessionBytes: number
): ByteChargeOutcome => {
	if (
		typeof callBytes !== 'number' ||
		!Number.isInteger(callBytes) ||
		callBytes < 0 ||
		callBytes > maxCallBytes
	)
		return { ok: false, reason: 'call_limit' };
	if (usedBytes < 0) return { ok: false, reason: 'invalid' };
	const nextUsed = usedBytes + callBytes;
	if (nextUsed > maxSessionBytes) return { ok: false, reason: 'session_limit' };
	return { ok: true, nextUsed };
};

/** Guards recursive crossing snapshot nesting depth. */
export const enterCrossingDepth = (depth: number, maxDepth: number): CrossingDepthOutcome => {
	if (!Number.isInteger(depth) || depth < 0 || depth >= maxDepth)
		return { ok: false, reason: 'depth_limit' };
	return { ok: true, nextDepth: depth + 1 };
};

/** Accounts one crossing snapshot node handle and any copied binary byte payload against host crossing limits. */
export const chargeCrossingNode = (
	state: CrossingBudgetState,
	binaryBytes: number,
	limits: CrossingBudgetLimits
): CrossingNodeOutcome => {
	if (
		!Number.isInteger(binaryBytes) ||
		binaryBytes < 0 ||
		state.handles < 0 ||
		state.binaryBytes < 0
	)
		return { ok: false, reason: 'invalid' };
	const nextHandles = state.handles + 1;
	if (nextHandles > limits.maxHandles) return { ok: false, reason: 'handle_limit' };
	const nextBinaryBytes = state.binaryBytes + binaryBytes;
	if (nextBinaryBytes > limits.maxBinaryBytes) return { ok: false, reason: 'binary_limit' };
	return { ok: true, next: { handles: nextHandles, binaryBytes: nextBinaryBytes } };
};

/** Computes session CPU accounting for one slice; a VM watchdog timeout charges at least the remaining budget. */
export const chargeSessionCpu = (
	usedNanos: number,
	limitNanos: number,
	measuredNanos: number,
	timedOut: boolean
): SessionCpuBilling => {
	const safeMeasured = measuredNanos > 0 ? measuredNanos : 0;
	const remaining = Math.max(0, limitNanos - usedNanos);
	const billedNanos = timedOut && safeMeasured < remaining ? remaining : safeMeasured;
	const nextUsedNanos = usedNanos + billedNanos;
	return {
		billedNanos,
		nextUsedNanos,
		exhausted: nextUsedNanos >= limitNanos
	};
};
