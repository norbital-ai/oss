// Pure zero-dependency outbound network SSRF classifier, IPv4-mapped IPv6 unwrapper, and redirect hop budget kernel.
// Directly imported by `net.ts` and `net.verify.tla.ts`.

export type Ipv6Groups = readonly [number, number, number, number, number, number, number, number];

export type ParsedIp =
	| Readonly<{ readonly family: 4; readonly ipv4: number }>
	| Readonly<{
			readonly family: 6;
			readonly groups: Ipv6Groups;
			readonly mappedIpv4: number | undefined;
	  }>;

export type RedirectStepInput = Readonly<{
	readonly hop: number;
	readonly maxRedirects: number;
	readonly status: number;
	readonly hasLocation: boolean;
	readonly sameOrigin: boolean;
	readonly method: string;
}>;

export type RedirectStepOutcome =
	| Readonly<{
			readonly kind: 'redirect';
			readonly nextHop: number;
			readonly stripCrossOriginHeaders: boolean;
			readonly nextMethod: string;
			readonly dropBody: boolean;
	  }>
	| Readonly<{ readonly kind: 'exceeded' }>
	| Readonly<{ readonly kind: 'respond'; readonly emptyBody: boolean }>;

const IPV4_OCTET_RE = /^(0|[1-9]\d{0,2})$/;
const IPV6_HEXTET_RE = /^[0-9a-fA-F]{1,4}$/;

const EXCLUDED_IPV4_CIDRS: readonly (readonly [network: number, prefix: number])[] = [
	[0x00000000, 8], // 0.0.0.0/8
	[0x0a000000, 8], // 10.0.0.0/8
	[0x64400000, 10], // 100.64.0.0/10
	[0x7f000000, 8], // 127.0.0.0/8
	[0xa9fe0000, 16], // 169.254.0.0/16
	[0xac100000, 12], // 172.16.0.0/12
	[0xc0000000, 24], // 192.0.0.0/24
	[0xc0000200, 24], // 192.0.2.0/24
	[0xc0a80000, 16], // 192.168.0.0/16
	[0xc6120000, 15], // 198.18.0.0/15
	[0xc6336400, 24], // 198.51.100.0/24
	[0xcb007100, 24], // 203.0.113.0/24
	[0xe0000000, 3] // 224.0.0.0/3
];

const parseIpv4 = (address: string): number | undefined => {
	const parts = address.split('.');
	if (parts.length !== 4) return undefined;
	let out = 0;
	for (const part of parts) {
		if (!IPV4_OCTET_RE.test(part)) return undefined;
		const octet = Number(part);
		if (octet > 255) return undefined;
		out = ((out << 8) | octet) >>> 0;
	}
	return out;
};

const parseIpv6Side = (side: string, allowEmbeddedV4: boolean): readonly number[] | undefined => {
	if (side === '') return [];
	const tokens = side.split(':');
	const groups: number[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === undefined || token === '') return undefined;
		if (allowEmbeddedV4 && i === tokens.length - 1 && token.includes('.')) {
			const v4 = parseIpv4(token);
			if (v4 === undefined) return undefined;
			groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
		} else {
			if (!IPV6_HEXTET_RE.test(token)) return undefined;
			groups.push(Number.parseInt(token, 16));
		}
	}
	return groups;
};

const toIpv6Tuple = (groups: readonly number[]): Ipv6Groups | undefined => {
	if (groups.length !== 8) return undefined;
	const g0 = groups[0];
	const g1 = groups[1];
	const g2 = groups[2];
	const g3 = groups[3];
	const g4 = groups[4];
	const g5 = groups[5];
	const g6 = groups[6];
	const g7 = groups[7];
	if (
		g0 === undefined ||
		g1 === undefined ||
		g2 === undefined ||
		g3 === undefined ||
		g4 === undefined ||
		g5 === undefined ||
		g6 === undefined ||
		g7 === undefined
	)
		return undefined;
	return [g0, g1, g2, g3, g4, g5, g6, g7];
};

const parseIpv6 = (address: string): Ipv6Groups | undefined => {
	if (!address.includes(':') || /[\s[\]%]/.test(address)) return undefined;
	const halves = address.split('::');
	if (halves.length > 2) return undefined;
	if (halves.length === 1) {
		const full = parseIpv6Side(halves[0] ?? '', true);
		return full === undefined ? undefined : toIpv6Tuple(full);
	}
	const left = parseIpv6Side(halves[0] ?? '', false);
	const right = parseIpv6Side(halves[1] ?? '', true);
	if (left === undefined || right === undefined) return undefined;
	const missing = 8 - (left.length + right.length);
	if (missing < 1) return undefined;
	const expanded: number[] = [...left];
	for (let i = 0; i < missing; i += 1) expanded.push(0);
	expanded.push(...right);
	return toIpv6Tuple(expanded);
};

const inIpv4Cidr = (ip: number, network: number, prefix: number): boolean => {
	const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
	return (ip & mask) === (network & mask);
};

const isExcludedIpv4 = (ip: number): boolean =>
	EXCLUDED_IPV4_CIDRS.some(([network, prefix]) => inIpv4Cidr(ip, network, prefix));

const equalIpv6 = (a: Ipv6Groups, b: Ipv6Groups): boolean =>
	a[0] === b[0] &&
	a[1] === b[1] &&
	a[2] === b[2] &&
	a[3] === b[3] &&
	a[4] === b[4] &&
	a[5] === b[5] &&
	a[6] === b[6] &&
	a[7] === b[7];

const matchesRefused = (parsed: ParsedIp, refused: readonly ParsedIp[]): boolean =>
	refused.some((entry) => {
		if (parsed.family === 4) {
			return entry.family === 4 ? entry.ipv4 === parsed.ipv4 : entry.mappedIpv4 === parsed.ipv4;
		}
		if (entry.family === 6) return equalIpv6(entry.groups, parsed.groups);
		return parsed.mappedIpv4 !== undefined && parsed.mappedIpv4 === entry.ipv4;
	});

/** Unwraps `::ffff:0:0/96` IPv4-mapped IPv6 addresses to their embedded 32-bit IPv4 value. */
export const unwrapIpv4Mapped = (groups: Ipv6Groups): number | undefined =>
	groups[0] === 0 &&
	groups[1] === 0 &&
	groups[2] === 0 &&
	groups[3] === 0 &&
	groups[4] === 0 &&
	groups[5] === 0xffff
		? ((groups[6] << 16) | groups[7]) >>> 0
		: undefined;

/** Parses a bare numeric IPv4 or IPv6 literal, annotating IPv4-mapped IPv6 with its unwrapped IPv4 value. */
export const parseIpAddress = (address: string): ParsedIp | undefined => {
	const ipv4 = parseIpv4(address);
	if (ipv4 !== undefined) return { family: 4, ipv4 };
	const groups = parseIpv6(address);
	if (groups === undefined) return undefined;
	return { family: 6, groups, mappedIpv4: unwrapIpv4Mapped(groups) };
};

/** Whether `address` is a globally routable public IP not in private, loopback, mapped, reserved, or refused ranges. */
export const isPublicWebAddress = (address: string, refused: readonly ParsedIp[] = []): boolean => {
	const parsed = parseIpAddress(address);
	if (parsed === undefined || matchesRefused(parsed, refused)) return false;
	if (parsed.family === 4) return !isExcludedIpv4(parsed.ipv4);
	if (parsed.mappedIpv4 !== undefined) return false;
	if ((parsed.groups[0] & 0xe000) !== 0x2000) return false;
	if (parsed.groups[0] === 0x2001 && parsed.groups[1] === 0x0000) return false;
	if (parsed.groups[0] === 0x2001 && parsed.groups[1] === 0x0002 && parsed.groups[2] === 0x0000)
		return false;
	if (parsed.groups[0] === 0x2001 && parsed.groups[1] === 0x0db8) return false;
	if (parsed.groups[0] === 0x2002) return false;
	if (parsed.groups[0] === 0x3fff && (parsed.groups[1] & 0xf000) === 0x0000) return false;
	return true;
};

/** Whether `address` is strictly a loopback IP (`127.0.0.0/8` or `::1`). */
export const isLoopbackIp = (address: string): boolean => {
	const parsed = parseIpAddress(address);
	if (parsed === undefined) return false;
	if (parsed.family === 4) return inIpv4Cidr(parsed.ipv4, 0x7f000000, 8);
	return (
		parsed.groups[0] === 0 &&
		parsed.groups[1] === 0 &&
		parsed.groups[2] === 0 &&
		parsed.groups[3] === 0 &&
		parsed.groups[4] === 0 &&
		parsed.groups[5] === 0 &&
		parsed.groups[6] === 0 &&
		parsed.groups[7] === 1
	);
};

/** Whether `status` is a redirect of the Fetch standard; any other 3xx (a 304, a 300) is the answer itself. */
export const isRedirectStatus = (status: number): boolean =>
	status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/** Evaluates one HTTP response hop against the redirect budget, cross-origin credential stripping, and method rewrite rules. */
export const stepRedirectHop = (input: RedirectStepInput): RedirectStepOutcome => {
	if (isRedirectStatus(input.status) && input.hasLocation) {
		if (input.hop >= input.maxRedirects) return { kind: 'exceeded' };
		// a 303 changes every method but GET and HEAD, a 301 or 302 a POST alone
		const downgrade =
			input.status === 303
				? input.method !== 'GET' && input.method !== 'HEAD'
				: (input.status === 301 || input.status === 302) && input.method === 'POST';
		return {
			kind: 'redirect',
			nextHop: input.hop + 1,
			stripCrossOriginHeaders: !input.sameOrigin,
			nextMethod: downgrade ? 'GET' : input.method,
			dropBody: downgrade
		};
	}
	return {
		kind: 'respond',
		emptyBody: input.status === 204 || input.status === 205 || input.status === 304
	};
};
