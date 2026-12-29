// Pure zero-dependency app configuration validation, host-origin trust, and release-plan guard kernel
// (`./config.ts`, `./release.ts`, and `config.verify.tla.ts`).

/** Hosts a development build may reach over plain HTTP (`*.localhost` is loopback by RFC 6761). */
export const DEVELOPMENT_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '10.0.2.2'];

const APP_ID_RE = /^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const IOS_TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const HOST_PATTERN_RE =
	/^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type UrlAuthority = Readonly<{
	readonly protocol: string;
	readonly port: string;
	readonly hostname: string;
}>;

type ParsedAbsoluteUrl = Readonly<{
	readonly protocol: string;
	readonly username: string;
	readonly password: string;
	readonly hostname: string;
	readonly port: string;
	readonly origin: string;
	readonly search: string;
	readonly hash: string;
}>;

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/;
const HOST_LABEL_RE = /^[a-z0-9.-]+$/;

function parseAbsoluteUrl(raw: string): ParsedAbsoluteUrl | null {
	if (raw.length === 0 || /[\s\u0000-\u001f]/.test(raw)) return null;
	const match = SCHEME_RE.exec(raw);
	if (match === null) return null;
	const scheme = (match[1] ?? '').toLowerCase();
	const protocol = `${scheme}:`;
	const authority = match[2] ?? '';
	const rawSearch = match[4] ?? '';
	const rawHash = match[5] ?? '';
	const at = authority.lastIndexOf('@');
	const userinfo = at >= 0 ? authority.slice(0, at) : '';
	const hostport = at >= 0 ? authority.slice(at + 1) : authority;
	if (hostport.length === 0) return null;
	const colonUser = userinfo.indexOf(':');
	const username = colonUser >= 0 ? userinfo.slice(0, colonUser) : userinfo;
	const password = colonUser >= 0 ? userinfo.slice(colonUser + 1) : '';

	let rawHost = hostport;
	let rawPort = '';
	if (hostport.startsWith('[')) {
		const close = hostport.indexOf(']');
		if (close < 0) return null;
		rawHost = hostport.slice(0, close + 1).toLowerCase();
		const rest = hostport.slice(close + 1);
		if (rest.length > 0) {
			if (!rest.startsWith(':')) return null;
			rawPort = rest.slice(1);
		}
	} else {
		const colon = hostport.lastIndexOf(':');
		if (colon >= 0) {
			rawHost = hostport.slice(0, colon).toLowerCase();
			rawPort = hostport.slice(colon + 1);
		} else {
			rawHost = hostport.toLowerCase();
		}
		if (
			rawHost.length === 0 ||
			!HOST_LABEL_RE.test(rawHost) ||
			rawHost.startsWith('.') ||
			rawHost.endsWith('.')
		) {
			return null;
		}
	}

	let port = '';
	if (rawPort.length > 0) {
		if (!/^\d+$/.test(rawPort)) return null;
		const portNum = Number(rawPort);
		if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) return null;
		const isDefault =
			(protocol === 'http:' && portNum === 80) || (protocol === 'https:' && portNum === 443);
		port = isDefault ? '' : String(portNum);
	}

	return {
		protocol,
		username,
		password,
		hostname: rawHost,
		port,
		origin: `${protocol}//${rawHost}${port === '' ? '' : `:${port}`}`,
		search: rawSearch.length > 1 ? rawSearch : '',
		hash: rawHash.length > 1 ? rawHash : ''
	};
}

export type ReleasePlatform = 'ios' | 'android';

export type ReleaseStepPlan =
	| { readonly platform: 'ios'; readonly destination: 'export' | 'upload' }
	| { readonly platform: 'android'; readonly uploadToPlay: boolean };

/** True when `host` is an explicit development loopback or emulator host (`localhost`, `*.localhost`, `127.0.0.1`, `10.0.2.2`). */
export function isDevelopmentHost(host: string): boolean {
	return DEVELOPMENT_HOSTS.includes(host) || host.endsWith('.localhost');
}

/** Validates an iOS bundle identifier / Android application ID (dot-separated Java identifiers, 2+ segments). */
export function isValidAppId(id: string): boolean {
	return APP_ID_RE.test(id);
}

/** Validates a store semantic version (`major.minor.patch`). */
export function isValidSemverVersion(version: string): boolean {
	return SEMVER_RE.test(version);
}

/** Validates an Apple Developer Team ID (10 uppercase ASCII alphanumeric characters). */
export function isValidIosTeamId(teamId: string): boolean {
	return IOS_TEAM_ID_RE.test(teamId);
}

/** Validates an `allow_navigation` host or wildcard subdomain pattern (`example.com` or `*.example.com`). */
export function isValidHostPattern(pattern: string): boolean {
	return HOST_PATTERN_RE.test(pattern);
}

/** Returns why `value` cannot be an app URL for `field`, or `undefined` when valid. */
export function validateAddressProblem(field: string, value: string): string | undefined {
	const url = parseAbsoluteUrl(value);
	if (url === null) return `${field} must be an absolute URL`;
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isDevelopmentHost(url.hostname)))
		return `${field} must use https (http is allowed only for ${DEVELOPMENT_HOSTS.join(', ')} and *.localhost)`;
	if (url.username !== '' || url.password !== '') return `${field} must not carry credentials`;
	if (url.search !== '' || url.hash !== '') return `${field} must not carry a query or fragment`;
	return undefined;
}

/** Returns why `value` cannot be a host origin (scheme + host + optional port, no path/slash), or `undefined` when valid. */
export function validateHostOriginProblem(value: string): string | undefined {
	const base = validateAddressProblem('host', value);
	if (base !== undefined) return base;
	return parseAbsoluteUrl(value)?.origin === value
		? undefined
		: 'host must be an origin: lowercase scheme, host and optional port, with no path or trailing slash';
}

/** True when `url` matches `host`'s scheme and port and equals `host`'s hostname or is one of its subdomains. */
export function isTrustedOnHost(host: UrlAuthority, url: UrlAuthority): boolean {
	return (
		url.protocol === host.protocol &&
		url.port === host.port &&
		(url.hostname === host.hostname || url.hostname.endsWith(`.${host.hostname}`))
	);
}

/** Validates cross-field trust relationships between `host`, optional `workspace`, and optional `start`. */
export function validateOriginConsistency(input: {
	readonly host: string;
	readonly workspace?: string | undefined;
	readonly start?: string | undefined;
}): string | undefined {
	const hostUrl = parseAbsoluteUrl(input.host);
	if (hostUrl === null) return 'host must be an absolute URL';
	if (input.workspace !== undefined) {
		const workspaceUrl = parseAbsoluteUrl(input.workspace);
		if (workspaceUrl === null || !isTrustedOnHost(hostUrl, workspaceUrl)) {
			return `workspace ${input.workspace} is not on host ${input.host} or one of its subdomains`;
		}
		if (input.start !== undefined) {
			const startUrl = parseAbsoluteUrl(input.start);
			if (
				startUrl === null ||
				!isTrustedOnHost(hostUrl, startUrl) ||
				startUrl.origin !== workspaceUrl.origin
			) {
				return 'start must be on the app host, or the pinned workspace origin';
			}
		}
		return undefined;
	}
	if (input.start !== undefined) {
		const startUrl = parseAbsoluteUrl(input.start);
		if (startUrl === null || !isTrustedOnHost(hostUrl, startUrl)) {
			return 'start must be on the app host, or the pinned workspace origin';
		}
	}
	return undefined;
}

/** Returns the first non-HTTPS address configured on a store release (`host`, `workspace`, or `start`), or `undefined` if all are HTTPS. */
export function findCleartextReleaseAddress(input: {
	readonly host: string;
	readonly workspace?: string | undefined;
	readonly start?: string | undefined;
}): string | undefined {
	for (const address of [input.host, input.workspace, input.start]) {
		if (address === undefined) continue;
		const parsed = parseAbsoluteUrl(address);
		if (parsed === null || parsed.protocol !== 'https:') return address;
	}
	return undefined;
}

/** Decides App Store Connect auth handling: optional all-absent on local export, required complete set on upload or partial config. */
export function planAppStoreAuthMode(
	upload: boolean,
	presentCount: number,
	totalRequired: number
): 'omit' | 'require' | 'incomplete' {
	if (!upload && presentCount === 0) return 'omit';
	return presentCount === totalRequired ? 'require' : 'incomplete';
}

/** Plans per-platform release execution steps for `build` vs `deploy` with duplicate platforms deduplicated in order. */
export function planReleaseTargets(
	mode: 'build' | 'deploy',
	platforms: readonly ReleasePlatform[]
): readonly ReleaseStepPlan[] {
	const seen = new Set<ReleasePlatform>();
	const steps: ReleaseStepPlan[] = [];
	for (const platform of platforms) {
		if (seen.has(platform)) continue;
		seen.add(platform);
		if (platform === 'ios') {
			steps.push({ platform: 'ios', destination: mode === 'deploy' ? 'upload' : 'export' });
		} else {
			steps.push({ platform: 'android', uploadToPlay: mode === 'deploy' });
		}
	}
	return steps;
}
