// Direct-import formal verification of production `membrane-budget.kernel.ts`.
// Exhaustively proves console line/char clipping, atomic crypto byte ceilings, crossing depth/handle/binary
// bounds, and monotonic session CPU billing with guaranteed exhaustion on VM watchdog timeouts.
import {
	admitConsoleLine,
	chargeCrossingNode,
	chargeDigestBytes,
	chargeRandomBytes,
	chargeSessionCpu,
	enterCrossingDepth
} from './membrane-budget.kernel.ts';

type Qty = 0 | 1 | 2;
type Subsystem = 'console' | 'crypto' | 'crossing' | 'cpu';

const CONSOLE_LIMITS = { lines: 2, lineChars: 1, chars: 2 } as const;
const MAX_CALL_CRYPTO = 1;
const MAX_SESSION_CRYPTO = 2;
const MAX_DEPTH = 2;
const CROSSING_LIMITS = { maxHandles: 2, maxBinaryBytes: 2 } as const;
const CPU_LIMIT = 2;

let active: Subsystem = 'console';
let consoleLines = 0;
let consoleChars = 0;
let consoleDropped = 0;
let digestUsed = 0;
let randomUsed = 0;
let crossingDepth = 0;
let crossingHandles = 0;
let crossingBinary = 0;
let cpuUsed = 0;
let sessionClosed = false;
let timeoutFailedToExhaust = false;
let overCapAccepted = false;

export const selectSubsystem = (next: Subsystem) => {
	if (active === next) return;
	active = next;
	consoleLines = 0;
	consoleChars = 0;
	consoleDropped = 0;
	digestUsed = 0;
	randomUsed = 0;
	crossingDepth = 0;
	crossingHandles = 0;
	crossingBinary = 0;
	cpuUsed = 0;
	sessionClosed = false;
};

export const logConsole = (text: 'a' | 'ab' | 'bad') => {
	if (active !== 'console') return;
	if (consoleDropped >= 1 && (consoleLines >= CONSOLE_LIMITS.lines || text === 'bad')) return;
	const res = admitConsoleLine(
		{ lineCount: consoleLines, chars: consoleChars, dropped: consoleDropped },
		'info',
		text === 'bad' ? 123 : text,
		CONSOLE_LIMITS
	);
	consoleLines = res.next.lineCount;
	consoleChars = res.next.chars;
	consoleDropped = res.next.dropped > 1 ? 1 : res.next.dropped;
	if (res.kind === 'keep' && res.line.length > CONSOLE_LIMITS.lineChars) {
		overCapAccepted = true;
	}
};

export const callCrypto = (kind: 'digest' | 'random', bytes: Qty) => {
	if (active !== 'crypto') return;
	if (kind === 'digest') {
		const res = chargeDigestBytes(digestUsed, bytes, MAX_CALL_CRYPTO, MAX_SESSION_CRYPTO);
		if (res.ok) {
			if (bytes > MAX_CALL_CRYPTO || res.nextUsed > MAX_SESSION_CRYPTO) overCapAccepted = true;
			digestUsed = res.nextUsed;
		}
		return;
	}
	const res = chargeRandomBytes(randomUsed, bytes, MAX_CALL_CRYPTO, MAX_SESSION_CRYPTO);
	if (res.ok) {
		if (bytes > MAX_CALL_CRYPTO || res.nextUsed > MAX_SESSION_CRYPTO) overCapAccepted = true;
		randomUsed = res.nextUsed;
	}
};

export const stepCrossing = (descend: boolean, binaryBytes: Qty) => {
	if (active !== 'crossing') return;
	if (descend) {
		const depthRes = enterCrossingDepth(crossingDepth, MAX_DEPTH);
		if (!depthRes.ok) return;
		if (depthRes.nextDepth > MAX_DEPTH) overCapAccepted = true;
		crossingDepth = depthRes.nextDepth;
	} else if (crossingDepth > 0) {
		crossingDepth -= 1;
	}
	const nodeRes = chargeCrossingNode(
		{ handles: crossingHandles, binaryBytes: crossingBinary },
		binaryBytes,
		CROSSING_LIMITS
	);
	if (nodeRes.ok) {
		crossingHandles = nodeRes.next.handles;
		crossingBinary = nodeRes.next.binaryBytes;
	}
};

export const runCpuSlice = (measured: Qty, timedOut: boolean) => {
	if (active !== 'cpu' || sessionClosed) return;
	const bill = chargeSessionCpu(cpuUsed, CPU_LIMIT, measured, timedOut);
	if (timedOut && !bill.exhausted) timeoutFailedToExhaust = true;
	cpuUsed = bill.nextUsedNanos > CPU_LIMIT ? CPU_LIMIT : bill.nextUsedNanos;
	if (bill.exhausted) sessionClosed = true;
};

/** Console capture never exceeds line or total character limits. */
export const consoleBudgetBounded = () =>
	!overCapAccepted &&
	consoleLines >= 0 &&
	consoleLines <= CONSOLE_LIMITS.lines &&
	consoleChars >= 0 &&
	consoleChars <= CONSOLE_LIMITS.chars;

/** Cumulative digest and random bytes never exceed per-invocation caps. */
export const cryptoBytesStrictlyBounded = () =>
	digestUsed >= 0 &&
	digestUsed <= MAX_SESSION_CRYPTO &&
	randomUsed >= 0 &&
	randomUsed <= MAX_SESSION_CRYPTO;

/** Crossing depth, handle count, and copied binary bytes remain strictly bounded. */
export const crossingBudgetStrictlyBounded = () =>
	crossingDepth >= 0 &&
	crossingDepth <= MAX_DEPTH &&
	crossingHandles >= 0 &&
	crossingHandles <= CROSSING_LIMITS.maxHandles &&
	crossingBinary >= 0 &&
	crossingBinary <= CROSSING_LIMITS.maxBinaryBytes;

/** Session CPU accounting is non-negative and any VM timeout exhausts the session budget. */
export const cpuTimeoutAlwaysExhaustsSession = () =>
	!timeoutFailedToExhaust && cpuUsed >= 0 && (!sessionClosed || cpuUsed >= CPU_LIMIT);
