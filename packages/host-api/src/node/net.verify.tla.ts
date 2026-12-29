// Direct-import formal verification of production `net.kernel.ts`.
// Exhaustively verifies SSRF IPv4/IPv6 CIDR exclusion, IPv4-mapped IPv6 unwrapping, platform-address refusal,
// loopback isolation, and HTTP redirect hop budget / cross-origin credential stripping / method downgrade rules.
import {
	isLoopbackIp,
	isPublicWebAddress,
	parseIpAddress,
	stepRedirectHop,
	unwrapIpv4Mapped,
	type ParsedIp
} from './net.kernel.ts';

type HopScenario =
	| 'pub_v4_200'
	| 'pub_v6_302_same'
	| 'pub_v4_302_cross'
	| 'pub_v4_307_cross'
	| 'platform_ip_200'
	| 'loopback_v4'
	| 'mapped_v6_loopback';
type Method = 'GET' | 'POST';
type RequestPhase = 'ready' | 'done' | 'exceeded' | 'blocked';

const MAX_REDIRECTS = 2;
const REFUSED_IP = parseIpAddress('9.9.9.9');
const PRIVATE_OR_MAPPED_SAMPLES = [
	'0.0.0.1',
	'10.0.0.1',
	'100.64.0.1',
	'127.0.0.1',
	'169.254.169.254',
	'172.16.0.1',
	'192.0.0.1',
	'192.0.2.1',
	'192.168.1.1',
	'198.18.0.1',
	'198.51.100.1',
	'203.0.113.1',
	'224.0.0.1',
	'255.255.255.255',
	'::1',
	'fc00::1',
	'fd00::1',
	'fe80::1',
	'2001::1',
	'2001:db8::1',
	'2002:0101:0101::1',
	'::ffff:127.0.0.1',
	'::ffff:10.0.0.1',
	'::ffff:1.1.1.1',
	'::ffff:9.9.9.9',
	'not-an-ip'
] as const;

let hop: 0 | 1 | 2 = 0;
let phase: RequestPhase = 'ready';
let method: Method = 'POST';
let hasAuthHeader = true;
let hasBody = true;
let platformRefused = false;
let reachedNonPublic = false;
let leakedCrossOriginAuth = false;
let hopOverflowed = false;

const refusedList = (): readonly ParsedIp[] =>
	platformRefused && REFUSED_IP !== undefined ? [REFUSED_IP] : [];

export const togglePlatformRefusal = () => {
	if (hop !== 0 || phase !== 'ready' || method !== 'POST') return;
	platformRefused = !platformRefused;
};

export const beginRequest = (m: Method) => {
	if (phase === 'ready' && hop === 0 && method === m) return;
	hop = 0;
	phase = 'ready';
	method = m;
	hasAuthHeader = true;
	hasBody = m === 'POST';
};

export const executeHop = (scenario: HopScenario) => {
	if (phase !== 'ready') return;
	const target =
		scenario === 'pub_v6_302_same'
			? '2606:4700:4700::1111'
			: scenario === 'platform_ip_200'
				? '9.9.9.9'
				: scenario === 'loopback_v4'
					? '127.0.0.1'
					: scenario === 'mapped_v6_loopback'
						? '::ffff:127.0.0.1'
						: '1.1.1.1';
	const status =
		scenario === 'pub_v6_302_same' || scenario === 'pub_v4_302_cross'
			? 302
			: scenario === 'pub_v4_307_cross'
				? 307
				: 200;
	const sameOrigin = scenario !== 'pub_v4_302_cross' && scenario !== 'pub_v4_307_cross';
	const refused = refusedList();
	const allowed = isPublicWebAddress(target, refused);
	const expectedAllowed =
		target === '1.1.1.1' ||
		target === '2606:4700:4700::1111' ||
		(target === '9.9.9.9' && !platformRefused);
	if (allowed !== expectedAllowed) reachedNonPublic = true;
	if (!allowed) {
		phase = 'blocked';
		return;
	}
	const outcome = stepRedirectHop({
		hop,
		maxRedirects: MAX_REDIRECTS,
		status,
		hasLocation: status >= 300,
		sameOrigin,
		method
	});
	if (outcome.kind === 'exceeded') {
		phase = 'exceeded';
		return;
	}
	if (outcome.kind === 'respond') {
		phase = 'done';
		return;
	}
	if (outcome.nextHop > MAX_REDIRECTS) {
		hopOverflowed = true;
		return;
	}
	hop = outcome.nextHop === 1 ? 1 : 2;
	if (!sameOrigin) {
		if (!outcome.stripCrossOriginHeaders) leakedCrossOriginAuth = true;
		hasAuthHeader = false;
	}
	method = outcome.nextMethod === 'GET' ? 'GET' : 'POST';
	if (outcome.dropBody) hasBody = false;
};

/** Every private, reserved, mapped, or dynamically platform-refused IP is always rejected. */
export const ssrfClassifierBlocksPrivateMappedAndRefused = () => {
	if (reachedNonPublic) return false;
	const refused = refusedList();
	if (hop === 0 && phase === 'ready' && method === 'POST') {
		for (const sample of PRIVATE_OR_MAPPED_SAMPLES) {
			if (isPublicWebAddress(sample, refused)) return false;
		}
		const mappedLoopback = parseIpAddress('::ffff:127.0.0.1');
		const unwrapped =
			mappedLoopback !== undefined && mappedLoopback.family === 6
				? unwrapIpv4Mapped(mappedLoopback.groups)
				: undefined;
		if (unwrapped !== 0x7f000001) return false;
		if (!isLoopbackIp('127.0.0.1') || !isLoopbackIp('::1') || isLoopbackIp('1.1.1.1')) return false;
	}
	return isPublicWebAddress('9.9.9.9', refused) === !platformRefused;
};

/** Redirect hops stay strictly within `[0, MAX_REDIRECTS]` and cross-origin hops strip credentials cleanly. */
export const redirectBudgetAndDowngradeSafety = () =>
	!hopOverflowed &&
	!leakedCrossOriginAuth &&
	hop >= 0 &&
	hop <= MAX_REDIRECTS &&
	!(method === 'GET' && hasBody) &&
	(phase !== 'ready' || hop <= MAX_REDIRECTS) &&
	(hasAuthHeader || hop > 0 || phase !== 'ready');
