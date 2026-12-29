// Direct-import formal verification of production `config.kernel.ts`.
// Proves strict HTTPS/dev-host admission, fail-closed subdomain/origin trust, app identity validation,
// store release cleartext refusal, and App Store Connect / multi-platform release-plan soundness.
import {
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
	type ReleasePlatform
} from './config.kernel.ts';

type HostCase = 'https_prod' | 'http_local' | 'http_sub_local' | 'http_prod' | 'host_with_path';
type WorkspaceCase =
	'none' | 'same_origin' | 'sub_https' | 'evil_suffix' | 'wrong_port' | 'http_local_sub';
type StartCase = 'none' | 'same_as_ws' | 'other_sub' | 'untrusted';
type ReleaseMode = 'build' | 'deploy';

let hostCase: HostCase = 'https_prod';
let releaseMode: ReleaseMode = 'build';

let cleartextAdmittedToRelease = false;
let untrustedOriginAdmitted = false;
let identityGuardBroken = false;
let releasePlanBroken = false;

const hostValueOf = (c: HostCase): string => {
	switch (c) {
		case 'https_prod':
			return 'https://apps.example.test';
		case 'http_local':
			return 'http://localhost:5173';
		case 'http_sub_local':
			return 'http://t1.localhost:5173';
		case 'http_prod':
			return 'http://apps.example.test';
		case 'host_with_path':
			return 'https://apps.example.test/sub';
	}
};

const workspaceValueOf = (c: WorkspaceCase): string | undefined => {
	switch (c) {
		case 'none':
			return undefined;
		case 'same_origin':
			return 'https://apps.example.test/acme';
		case 'sub_https':
			return 'https://t1.apps.example.test/acme';
		case 'evil_suffix':
			return 'https://evilapps.example.test/acme';
		case 'wrong_port':
			return 'https://apps.example.test:8443/acme';
		case 'http_local_sub':
			return 'http://t1.localhost:5173/acme';
	}
};

const startValueOf = (ws: WorkspaceCase, st: StartCase): string | undefined => {
	switch (st) {
		case 'none':
			return undefined;
		case 'same_as_ws':
			return ws === 'sub_https'
				? 'https://t1.apps.example.test/boot'
				: ws === 'http_local_sub'
					? 'http://t1.localhost:5173/boot'
					: 'https://apps.example.test/boot';
		case 'other_sub':
			return 'https://other.apps.example.test/boot';
		case 'untrusted':
			return 'https://evil.other.test/boot';
	}
};

export function selectHostAndMode(nextHost: HostCase, nextMode: ReleaseMode) {
	hostCase = nextHost;
	releaseMode = nextMode;
}

export function probeOrigins(wsCase: WorkspaceCase, stCase: StartCase) {
	const host = hostValueOf(hostCase);
	const workspace = workspaceValueOf(wsCase);
	const start = startValueOf(wsCase, stCase);

	const hostErr = validateHostOriginProblem(host);
	if ((hostCase === 'http_prod' || hostCase === 'host_with_path') && hostErr === undefined) {
		untrustedOriginAdmitted = true;
	}
	if (
		(hostCase === 'https_prod' || hostCase === 'http_local' || hostCase === 'http_sub_local') &&
		hostErr !== undefined
	) {
		untrustedOriginAdmitted = true;
	}

	if (isDevelopmentHost('apps.example.test') || !isDevelopmentHost('t1.localhost')) {
		untrustedOriginAdmitted = true;
	}
	if (validateAddressProblem('workspace', 'https://u:p@apps.example.test/a') === undefined) {
		untrustedOriginAdmitted = true;
	}
	if (
		isTrustedOnHost(
			{ protocol: 'https:', port: '', hostname: 'apps.example.test' },
			{ protocol: 'https:', port: '', hostname: 'evilapps.example.test' }
		) ||
		!isTrustedOnHost(
			{ protocol: 'https:', port: '', hostname: 'apps.example.test' },
			{ protocol: 'https:', port: '', hostname: 't1.apps.example.test' }
		)
	) {
		untrustedOriginAdmitted = true;
	}

	const consistencyErr = validateOriginConsistency({ host, workspace, start });
	if (
		(wsCase === 'evil_suffix' || wsCase === 'wrong_port' || stCase === 'untrusted') &&
		consistencyErr === undefined
	) {
		untrustedOriginAdmitted = true;
	}
	if (
		hostCase === 'https_prod' &&
		wsCase === 'sub_https' &&
		stCase === 'other_sub' &&
		consistencyErr === undefined
	) {
		untrustedOriginAdmitted = true;
	}

	const plain = findCleartextReleaseAddress({ host, workspace, start });
	const hasHttp =
		host.startsWith('http://') ||
		(workspace !== undefined && workspace.startsWith('http://')) ||
		(start !== undefined && start.startsWith('http://'));
	if (hasHttp && plain === undefined) cleartextAdmittedToRelease = true;
	if (!hasHttp && plain !== undefined) cleartextAdmittedToRelease = true;
}

export function probeReleasePlan(
	ascPresent: 0 | 1 | 3,
	includeIos: boolean,
	includeAndroid: boolean
) {
	const authMode = planAppStoreAuthMode(releaseMode === 'deploy', ascPresent, 3);
	if (releaseMode === 'deploy' && ascPresent === 0 && authMode !== 'incomplete') {
		releasePlanBroken = true;
	}
	if (releaseMode === 'build' && ascPresent === 0 && authMode !== 'omit') {
		releasePlanBroken = true;
	}
	if (ascPresent === 1 && authMode !== 'incomplete') {
		releasePlanBroken = true;
	}

	const platforms: ReleasePlatform[] = [
		...(includeIos ? (['ios', 'ios'] as const) : []),
		...(includeAndroid ? (['android'] as const) : [])
	];
	const plan = planReleaseTargets(releaseMode, platforms);
	const expectedCount = (includeIos ? 1 : 0) + (includeAndroid ? 1 : 0);
	if (plan.length !== expectedCount) releasePlanBroken = true;
	for (const step of plan) {
		if (
			step.platform === 'ios' &&
			step.destination !== (releaseMode === 'deploy' ? 'upload' : 'export')
		) {
			releasePlanBroken = true;
		}
		if (step.platform === 'android' && step.uploadToPlay !== (releaseMode === 'deploy')) {
			releasePlanBroken = true;
		}
	}
}

export function probeIdentityPatterns(valid: boolean) {
	if (valid) {
		if (
			!isValidAppId('com.norbital.app') ||
			!isValidSemverVersion('1.2.3') ||
			!isValidIosTeamId('ABCDE12345') ||
			!isValidHostPattern('*.stripe.com')
		) {
			identityGuardBroken = true;
		}
	} else {
		if (
			isValidAppId('single') ||
			isValidAppId('com.bad-dash.app') ||
			isValidSemverVersion('1.2') ||
			isValidIosTeamId('short') ||
			isValidHostPattern('https://stripe.com')
		) {
			identityGuardBroken = true;
		}
	}
}

export function releaseNeverAdmitsCleartext() {
	return !cleartextAdmittedToRelease && releaseMode.length > 0;
}

export function hostTrustAndConsistencyEnforced() {
	return !untrustedOriginAdmitted && hostCase.length > 0;
}

export function identityAndReleasePlanSound() {
	return !identityGuardBroken && !releasePlanBroken && releaseMode.length > 0;
}
