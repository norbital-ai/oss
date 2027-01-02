// Direct-import formal verification of production `config.kernel.ts`: each rule as a table of inputs and answers.
// What an app configuration may say stands beside what it may not, written from the rules for app addresses, origins,
// store identities and release steps. A refused value has one fault only, so the check that looks for it cannot be dropped.
import {
	DEVELOPMENT_HOSTS,
	findCleartextReleaseAddress,
	isDevelopmentHost,
	isTrustedOnHost,
	isValidAppId,
	isValidHostPattern,
	isValidIosTeamId,
	isValidSemverVersion,
	planAppStoreAuthMode,
	planReleaseTargets,
	validateAddressProblem,
	validateHostOriginProblem,
	validateOriginConsistency,
	type ReleasePlatform,
	type ReleaseStepPlan,
	type UrlAuthority
} from './config.kernel.ts';

type Rule =
	| 'none'
	| 'development_host'
	| 'address'
	| 'origin'
	| 'trust'
	| 'consistency'
	| 'cleartext'
	| 'identity'
	| 'release';

const DEVELOPMENT: readonly string[] = ['localhost', '127.0.0.1', '10.0.2.2', 't1.localhost'];
const NOT_DEVELOPMENT: readonly string[] = [
	'',
	'apps.example.test',
	'evillocalhost',
	'localhost.example.test',
	'127.0.0.2',
	'10.0.2.3',
	'0.0.0.0'
];

const ORIGINS: readonly string[] = [
	'https://apps.example.test',
	'https://acme-1.example.test',
	'https://apps.example.test:8443',
	'https://apps.example.test:0',
	'https://apps.example.test:65535',
	'https://apps.example.test:80',
	'https://localhost',
	'https://[::1]',
	'https://[::1]:8443',
	'http://localhost',
	'http://localhost:5173',
	'http://localhost:443',
	'http://127.0.0.1:5173',
	'http://10.0.2.2:5173',
	'http://t1.localhost:5173'
];
/** Addresses a page may have though they are no origin: a path, a spelling, or a port the scheme implies. */
const ADDRESSES_ONLY: readonly string[] = [
	'https://apps.example.test/',
	'https://apps.example.test/acme/apps/cleaner',
	'https://apps.example.test/a:b@c',
	'https://[::1]/acme',
	'https://APPS.example.test',
	'HTTPS://apps.example.test',
	'https://apps.example.test:443',
	'https://apps.example.test:08443',
	'http://localhost:80',
	// an empty user, query or fragment is none, as a browser reads it
	'http://@localhost:5173',
	'https://apps.example.test?',
	'https://apps.example.test/acme#'
];
const NOT_ADDRESSES: readonly string[] = [
	// not absolute, or no host
	'',
	'apps.example.test',
	'//apps.example.test',
	'/acme',
	'https:apps.example.test',
	'https://',
	'https:///acme',
	'https://:443',
	'1https://apps.example.test',
	// a host that is no host
	'https://.apps.example.test',
	'https://apps.example.test.',
	'https://apps_1.example.test',
	'https://apps%2eexample.test',
	'https://evil.test\\.apps.example.test',
	'https://[::1',
	'https://[::1]8443',
	'https://apps.example.test /acme',
	' https://apps.example.test',
	'https://apps.example.test\n',
	// a port that is no port
	'https://apps.example.test:65536',
	'https://apps.example.test:-1',
	'https://apps.example.test:8443a',
	'https://[::1]:65536',
	// another scheme, or plain HTTP outside development
	'ftp://apps.example.test',
	'norbital://apps.example.test',
	'http://apps.example.test',
	'http://localhost.example.test',
	'http://evillocalhost',
	'http://10.0.2.3',
	'http://localhost@apps.example.test',
	// credentials: a user alone, a password alone, both
	'https://user@apps.example.test',
	'https://:secret@apps.example.test',
	'https://user:secret@apps.example.test',
	'https://apps.example.test@evil.test',
	'http://user@localhost:5173',
	// a query or a fragment
	'https://apps.example.test?a=1',
	'https://apps.example.test/acme?a=1',
	'https://apps.example.test#top',
	'https://apps.example.test/acme#top',
	'https://apps.example.test/acme?a=1#top'
];

const HOST: UrlAuthority = { protocol: 'https:', port: '', hostname: 'example.test' };
const PORTED: UrlAuthority = { protocol: 'https:', port: '8443', hostname: 'example.test' };
const TRUST: readonly (readonly [host: UrlAuthority, url: UrlAuthority, trusted: boolean])[] = [
	[HOST, HOST, true],
	[HOST, { ...HOST, hostname: 't1.example.test' }, true],
	[HOST, { ...HOST, hostname: 't1.apps.example.test' }, true],
	[PORTED, { ...PORTED, hostname: 't1.example.test' }, true],
	[HOST, { ...HOST, hostname: 'evilexample.test' }, false],
	[HOST, { ...HOST, hostname: 'example.test.evil.test' }, false],
	[HOST, { ...HOST, hostname: 'test' }, false],
	[HOST, { ...HOST, hostname: '' }, false],
	[HOST, { ...HOST, protocol: 'http:' }, false],
	[HOST, { ...HOST, protocol: 'http:', hostname: 't1.example.test' }, false],
	[HOST, PORTED, false],
	[HOST, { ...PORTED, hostname: 't1.example.test' }, false],
	[PORTED, HOST, false],
	[{ ...HOST, hostname: 't1.example.test' }, HOST, false]
];

type Addresses = Readonly<{
	host: string;
	workspace?: string | undefined;
	start?: string | undefined;
}>;
const H = 'https://example.test';
const CONSISTENT: readonly Addresses[] = [
	{ host: H },
	{ host: H, workspace: `${H}/acme` },
	{ host: H, workspace: 'https://acme.example.test/apps' },
	// an unpinned app starts anywhere on its host
	{ host: H, start: `${H}/choose` },
	{ host: H, start: 'https://launch.example.test/choose' },
	// a pinned app starts on its workspace
	{ host: H, workspace: `${H}/acme`, start: `${H}/boot` },
	{ host: H, workspace: 'https://acme.example.test/apps', start: 'https://acme.example.test/boot' },
	{
		host: 'http://localhost:5173',
		workspace: 'http://t1.localhost:5173/acme',
		start: 'http://t1.localhost:5173/boot'
	}
];
const INCONSISTENT: readonly Addresses[] = [
	{ host: 'example.test' },
	{ host: H, workspace: 'acme' },
	{ host: H, workspace: 'https://evil.test/acme' },
	{ host: H, workspace: 'https://evilexample.test/acme' },
	{ host: H, workspace: 'http://example.test/acme' },
	{ host: H, workspace: 'https://example.test:8443/acme' },
	{ host: H, start: 'boot' },
	{ host: H, start: 'https://evil.test/boot' },
	{ host: H, start: 'http://example.test/boot' },
	{ host: H, start: 'https://example.test:8443/boot' },
	{ host: H, workspace: `${H}/acme`, start: 'boot' },
	{ host: H, workspace: `${H}/acme`, start: 'https://evil.test/boot' },
	{ host: H, workspace: 'https://evil.test/acme', start: 'https://evil.test/boot' },
	// another workspace of the same host
	{ host: H, workspace: 'https://acme.example.test', start: 'https://other.example.test' },
	{ host: H, workspace: `${H}/acme`, start: 'https://other.example.test' }
];

/** A store build names the first address that is not HTTPS: the host, then the workspace, then the start. */
const CLEARTEXT: readonly (readonly [addresses: Addresses, first: string | undefined])[] = [
	[{ host: H }, undefined],
	[{ host: H, workspace: `${H}/acme`, start: `${H}/boot` }, undefined],
	[{ host: 'http://localhost:5173' }, 'http://localhost:5173'],
	[{ host: H, workspace: 'http://localhost/a' }, 'http://localhost/a'],
	[{ host: H, start: 'http://localhost/b' }, 'http://localhost/b'],
	[{ host: H, workspace: `${H}/acme`, start: 'http://localhost/b' }, 'http://localhost/b'],
	[{ host: H, workspace: 'http://localhost/a', start: 'http://localhost/b' }, 'http://localhost/a'],
	[{ host: 'http://localhost', workspace: 'http://localhost/a' }, 'http://localhost'],
	[{ host: 'example.test' }, 'example.test'],
	[{ host: H, workspace: 'acme' }, 'acme']
];

const LABEL_63 = 'a23456789012345678901234567890123456789012345678901234567890123';
type Pattern = Readonly<{
	holds: (text: string) => boolean;
	valid: readonly string[];
	invalid: readonly string[];
}>;
const IDENTITIES: readonly Pattern[] = [
	{
		holds: isValidAppId,
		valid: ['com.norbital', 'com.norbital.app', 'Com.Norbital_2.app9', 'a.b'],
		invalid: [
			'',
			'norbital',
			'com.',
			'.com',
			'com..app',
			'com.norbital.',
			'1com.app',
			'com.1app',
			'com._app',
			'com.bad-dash',
			'com.norbital app',
			'com.app\n'
		]
	},
	{
		holds: isValidSemverVersion,
		valid: ['0.0.0', '1.2.3', '10.20.30'],
		invalid: [
			'',
			'1',
			'1.2',
			'1.2.3.4',
			'v1.2.3',
			'1.2.3-beta',
			'1.2.x',
			'1..3',
			'-1.2.3',
			' 1.2.3'
		]
	},
	{
		holds: isValidIosTeamId,
		valid: ['ABCDE12345', 'ABCDEFGHIJ', '0123456789'],
		invalid: ['', 'ABCDE1234', 'ABCDE123456', 'abcde12345', 'ABCDE-2345', 'ABCDE1234 ']
	},
	{
		holds: isValidHostPattern,
		valid: [
			'example.test',
			'*.example.test',
			'localhost',
			'a.b-c.test',
			'10.0.2.2',
			LABEL_63,
			`*.${LABEL_63}.test`
		],
		invalid: [
			'',
			'*',
			'*.',
			'*example.test',
			'*.*.example.test',
			'apps.*.test',
			'.example.test',
			'example.test.',
			'example..test',
			'-example.test',
			'example-.test',
			'EXAMPLE.test',
			`${LABEL_63}4`,
			'https://example.test',
			'example.test:443',
			'example.test/acme'
		]
	}
];

/** A local export may leave all three App Store keys out; an upload, or some of them, needs all three. */
const AUTH: readonly (readonly [
	upload: boolean,
	present: number,
	mode: 'omit' | 'require' | 'incomplete'
])[] = [
	[false, 0, 'omit'],
	[false, 1, 'incomplete'],
	[false, 2, 'incomplete'],
	[false, 3, 'require'],
	[true, 0, 'incomplete'],
	[true, 1, 'incomplete'],
	[true, 2, 'incomplete'],
	[true, 3, 'require']
];

const IOS_EXPORT: ReleaseStepPlan = { platform: 'ios', destination: 'export' };
const IOS_UPLOAD: ReleaseStepPlan = { platform: 'ios', destination: 'upload' };
const ANDROID_BUILD: ReleaseStepPlan = { platform: 'android', uploadToPlay: false };
const ANDROID_UPLOAD: ReleaseStepPlan = { platform: 'android', uploadToPlay: true };
/** Each platform once, in the order first named; only a deploy uploads. */
const TARGETS: readonly (readonly [
	platforms: readonly ReleasePlatform[],
	build: readonly ReleaseStepPlan[],
	deploy: readonly ReleaseStepPlan[]
])[] = [
	[[], [], []],
	[['ios'], [IOS_EXPORT], [IOS_UPLOAD]],
	[['android'], [ANDROID_BUILD], [ANDROID_UPLOAD]],
	[
		['ios', 'android'],
		[IOS_EXPORT, ANDROID_BUILD],
		[IOS_UPLOAD, ANDROID_UPLOAD]
	],
	[
		['android', 'ios', 'android', 'ios'],
		[ANDROID_BUILD, IOS_EXPORT],
		[ANDROID_UPLOAD, IOS_UPLOAD]
	]
];

let rule: Rule = 'none';

const sameStep = (a: ReleaseStepPlan, b: ReleaseStepPlan | undefined): boolean =>
	a.platform === 'ios'
		? b !== undefined && b.platform === 'ios' && a.destination === b.destination
		: b !== undefined && b.platform === 'android' && a.uploadToPlay === b.uploadToPlay;
const sameSteps = (a: readonly ReleaseStepPlan[], b: readonly ReleaseStepPlan[]): boolean =>
	a.length === b.length && a.every((step, at) => sameStep(step, b[at]));

const names = (problem: string | undefined, field: string): boolean =>
	problem !== undefined && problem.startsWith(`${field} `);

export const readRule = (next: Exclude<Rule, 'none'>) => {
	rule = next;
};

/** Plain HTTP is for this machine and the emulator's view of it, and for no name that only looks like them. */
export const developmentHostsAreThisMachine = () =>
	rule !== 'development_host' ||
	(DEVELOPMENT.every((host) => isDevelopmentHost(host)) &&
		DEVELOPMENT_HOSTS.every((host) => DEVELOPMENT.includes(host)) &&
		NOT_DEVELOPMENT.every((host) => !isDevelopmentHost(host)));

/** Every HTTPS page, and a development page over HTTP, can be an app's address. */
export const soundAddressesAreAccepted = () =>
	rule !== 'address' ||
	[...ORIGINS, ...ADDRESSES_ONLY].every(
		(address) => validateAddressProblem('start', address) === undefined
	);

/** One fault refuses an address, and the refusal names the field it stands in. */
export const faultyAddressesAreRefusedByField = () =>
	rule !== 'address' ||
	NOT_ADDRESSES.every(
		(address) =>
			names(validateAddressProblem('start', address), 'start') &&
			names(validateAddressProblem('workspace', address), 'workspace')
	);

/** The host is an origin written exactly as a browser writes one. */
export const theHostIsAnExactOrigin = () =>
	rule !== 'origin' ||
	(ORIGINS.every((origin) => validateHostOriginProblem(origin) === undefined) &&
		[...ADDRESSES_ONLY, ...NOT_ADDRESSES].every((address) =>
			names(validateHostOriginProblem(address), 'host')
		));

/** A host trusts itself and its subdomains, on its own scheme and port. */
export const aHostTrustsItselfAndItsSubdomains = () =>
	rule !== 'trust' || TRUST.every(([host, url, trusted]) => isTrustedOnHost(host, url) === trusted);

/** The workspace is on the host, and the start is on the workspace or, when none is pinned, on the host. */
export const addressesAgreeWithEachOther = () =>
	rule !== 'consistency' ||
	(CONSISTENT.every((addresses) => validateOriginConsistency(addresses) === undefined) &&
		INCONSISTENT.every((addresses) => (validateOriginConsistency(addresses) ?? '').length > 0));

/** A store build is told which address is not HTTPS, and told of none when all are. */
export const theFirstCleartextAddressIsNamed = () =>
	rule !== 'cleartext' ||
	CLEARTEXT.every(([addresses, first]) => findCleartextReleaseAddress(addresses) === first);

/** Store identities and host patterns are accepted up to their limits and refused one past them. */
export const identitiesKeepTheirShape = () =>
	rule !== 'identity' ||
	IDENTITIES.every(
		({ holds, valid, invalid }) =>
			valid.every((text) => holds(text)) && invalid.every((text) => !holds(text))
	);

/** A release uploads only on deploy, runs each platform once, and asks for App Store keys only when it needs them. */
export const aReleaseRunsExactlyItsSteps = () =>
	rule !== 'release' ||
	(AUTH.every(([upload, present, mode]) => planAppStoreAuthMode(upload, present, 3) === mode) &&
		TARGETS.every(
			([platforms, build, deploy]) =>
				sameSteps(planReleaseTargets('build', platforms), build) &&
				sameSteps(planReleaseTargets('deploy', platforms), deploy)
		));
