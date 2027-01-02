// Rate limits: fixed windows counted first in the serving process's memory, persisted as a piece of the statement of what
// they admitted (`fus_rate`: an act, a message, a manual start), and loaded in one read at activation
// (`OPEN_WINDOWS_SQL`). Client addresses
// are resolved through the trusted-proxy list; IPv6 counts by its /64; an address never reaches a bucket key in plain text.
// Limits charge requests (HTTP acts, reads, uploads, agent posts, sign-in, envoy traffic) and an automation's manual starts
// (its own `limit`, callables/index.ts); cron and model effect runs and run bodies' acts are never limited.
import { Result, Schema } from 'effect';
import type { Chain } from '../write/sql.ts';
import type { Authority } from '../contracts.ts';
import { createHmac } from 'node:crypto';
import { duration } from '../runs/time.ts';
import {
	MAX_BUCKETS,
	RateWindows,
	resetAfter,
	windowStart,
	type Charge
} from './rate-windows.kernel.ts';
export { RateWindows, resetAfter, type Charge };

/** `'600/min'` → 600 per 60 000 ms; `'1/15min'` → 1 per 900 000 ms. */
export function parse_rate(rate: string): { limit: number; windowMs: number } {
	const [n, unit] = rate.split('/');
	if (n === undefined || unit === undefined)
		throw new Error('A rate needs a count and window separated by /.');
	return {
		limit: Number(n),
		windowMs: Result.getOrThrow(duration(/^\d/.test(unit) ? unit : `1${unit}`))
	};
}
/** One row of `OPEN_WINDOWS_SQL`. */
export const OpenWindow = Schema.Struct({
	rule: Schema.String,
	bucket: Schema.String,
	end: Schema.Number,
	n: Schema.Number
});
/**
 * The one read that loads a tenant's open windows. A rule names its own length (`agent:100/h:actor`, `start:import:30/min`),
 * so a window that ended is not read: a busy day saves more ended minutes than the memory holds, and an open hour must not
 * wait behind them. What ends last comes first. Sign-in's rules name no length and are judged by their statement alone.
 */
export const OPEN_WINDOWS_SQL = `WITH lengths AS MATERIALIZED (
		SELECT rule, make_interval(secs => extract(epoch FROM (CASE WHEN every ~ '^[0-9]' THEN every ELSE '1' || every END)::interval)::float8) AS length
		FROM (SELECT DISTINCT rule FROM fus_rate) rules, LATERAL (SELECT substring(rule FROM '/([0-9.]*(?:s|min|h|d))(?::|$)') AS every) named
	)
	SELECT rule, bucket, (extract(epoch FROM window_start + length) * 1000)::float8 AS "end", n FROM fus_rate JOIN lengths USING (rule)
	WHERE window_start > now() - length ORDER BY "end" DESC LIMIT ${MAX_BUCKETS}`;

/**
 * The persisted piece of an act's statement: CTE `rate` upserts every bucket and returns only the ones still under
 * their limit, so `(SELECT count(*) FROM rate) = charges.length` is the gate the rest of the statement conditions on
 * (as the one write statement: a refused increment still counts, and the act's writes do not happen).
 */
export function ratePiece(c: Chain, charges: readonly Charge[], nowMs: number): string {
	if (charges.length === 0) {
		c.cte('rate', 'SELECT 1 WHERE false');
		return 'true';
	}
	const rows = charges.map(
		(charge) =>
			`(${c.p(charge.rule)}, ${c.p(charge.bucket)}, ${c.p(new Date(windowStart(nowMs, charge.windowMs)).toISOString())}::timestamptz, ${c.p(charge.limit)}::int)`
	);
	c.cte(
		'rate_in',
		`SELECT * FROM (VALUES ${rows.join(', ')}) AS r(rule, bucket, window_start, lim)`
	);
	c.cte(
		'rate',
		`INSERT INTO fus_rate (rule, bucket, window_start, n) SELECT rule, bucket, window_start, 1 FROM rate_in
	ON CONFLICT (rule, bucket, window_start) DO UPDATE SET n = fus_rate.n + 1
	RETURNING rule, bucket, window_start, n`
	);
	return `((SELECT count(*) FROM rate JOIN rate_in USING (rule, bucket, window_start) WHERE rate.n <= rate_in.lim) = ${charges.length})`;
}

/** Charges `RateWindows` counted and let through, and when. */
export type Charged = { readonly charges: readonly Charge[]; readonly now: number };
/**
 * Saves charges memory already judged, in the statement of the work they admitted. It gates nothing; a bucket several
 * messages charged is one row (a statement cannot touch one row twice).
 */
export function chargedPiece(c: Chain, { charges, now }: Charged): void {
	if (charges.length === 0) return;
	const rows = charges.map(({ rule, bucket, windowMs }) => ({
		rule,
		bucket,
		window_start: new Date(windowStart(now, windowMs)).toISOString()
	}));
	c.cte(
		'charged',
		`INSERT INTO fus_rate (rule, bucket, window_start, n)
	SELECT rule, bucket, window_start, count(*)::int FROM jsonb_to_recordset(${c.p(rows)}::jsonb) AS r(rule text, bucket text, window_start timestamptz)
	GROUP BY rule, bucket, window_start
	ON CONFLICT (rule, bucket, window_start) DO UPDATE SET n = fus_rate.n + excluded.n`
	);
}

// ── addresses ──
/** Dotted-quad IPv4 (no leading zeros, as `node:net` accepts it): its four bytes, else null. */
const ipv4 = (a: string): [number, number, number, number] | null => {
	const parts = a.split('.');
	if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p))) return null;
	const [first, second, third, fourth] = parts.map(Number);
	return first !== undefined &&
		second !== undefined &&
		third !== undefined &&
		fourth !== undefined &&
		[first, second, third, fourth].every((b) => b < 256)
		? [first, second, third, fourth]
		: null;
};
/** IPv6 text (with `::` and a trailing dotted quad): its eight 16-bit words, else null. */
const ipv6 = (a: string): number[] | null => {
	const halves = a.split('::');
	const [first, second] = halves;
	if (first === undefined || halves.length > 2) return null;
	const words = (part: string, last: boolean): number[] | null => {
		if (part === '') return [];
		const out: number[] = [];
		const groups = part.split(':');
		for (const [i, g] of groups.entries()) {
			const quad = last && i === groups.length - 1 && g.includes('.') ? ipv4(g) : null;
			if (quad !== null) out.push((quad[0] << 8) | quad[1], (quad[2] << 8) | quad[3]);
			else if (/^[0-9a-f]{1,4}$/i.test(g)) out.push(parseInt(g, 16));
			else return null;
		}
		return out;
	};
	const head = words(first, halves.length === 1),
		tail = second === undefined ? [] : words(second, true);
	if (head === null || tail === null) return null;
	const fill = 8 - head.length - tail.length;
	if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
	return [...head, ...Array<number>(fill).fill(0), ...tail];
};
/** An IPv4 address counts as itself, an IPv6 address by its /64 (one host is routinely given a whole /64). */
export function addressBucket(address: string): string {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
	if (mapped !== undefined) return mapped;
	const words = ipv6(address);
	if (words === null) return address;
	return `${words
		.slice(0, 4)
		.map((w) => w.toString(16))
		.join(':')}::/64`;
}
/** `HMAC-SHA256(ip_mac, key)`: IP and pre-sign-in address buckets never hold the value. */
export const macKey = (ipMac: Uint8Array, value: string): string =>
	createHmac('sha256', ipMac).update(value).digest('base64url');

// ── the buckets of one request ──
export type RateKind = 'act' | 'read' | 'upload' | 'agent' | 'register' | 'envoys.receive';
/** Whom `per` counts: resolved by the host before decode (the IP already MAC'd). */
type Who = { actor?: string; ip?: string; sender?: string; subject?: string };
/** Every applicable bucket of a request: the kind key and, when named, the callable key (`<c>.<query|action>`). */
export function charges_for(
	auth: Authority,
	kinds: readonly (RateKind | string)[],
	who: Who
): Charge[] {
	// two policies of one holder may declare the same limit: it is one bucket, charged once (the upsert of a statement
	// cannot touch one row twice)
	const out = new Map<string, Charge>();
	for (const rule of auth.limits) {
		if (!kinds.includes(rule.key)) continue;
		const bucket = who[rule.per];
		if (bucket === undefined) continue;
		const name = `${rule.key}:${rule.rate}:${rule.per}`;
		out.set(`${name}\u0000${bucket}`, { rule: name, bucket, ...parse_rate(rule.rate) });
	}
	return [...out.values()];
}
