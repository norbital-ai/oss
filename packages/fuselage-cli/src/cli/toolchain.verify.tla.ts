// Direct-import formal verification of production `toolchain.kernel.ts`.
// Exhaustively verifies 4-tier package-manager precedence, lockfile-order independence,
// and build bundler/AOT runtime gating across all input combinations.
import {
	LOCKFILE_NAMES,
	detectPackageManager,
	resolveBuildToolchain,
	type BundlerKind,
	type PackageManager
} from './toolchain.kernel.ts';

type Focus = 'pm' | 'build';
type PmChoice = 'none' | 'bun' | 'pnpm' | 'npm' | 'yarn' | 'unknown';
type LockBit = 'bun' | 'pnpm' | 'npm' | 'yarn';

let focus: Focus = 'pm';
let overrideChoice: PmChoice = 'none';
let fieldChoice: PmChoice = 'none';
let hasBunLock = false;
let hasPnpmLock = false;
let hasNpmLock = false;
let hasYarnLock = false;
let bundler: BundlerKind = 'vite';
let aot = false;
let isBun = false;

const rawOverride = (choice: PmChoice): string | undefined => {
	switch (choice) {
		case 'none':
			return undefined;
		case 'unknown':
			return 'deno@2.0.0';
		default:
			return choice;
	}
};

const rawField = (choice: PmChoice): string | undefined => {
	switch (choice) {
		case 'none':
			return undefined;
		case 'unknown':
			return 'corepack@1.0.0';
		case 'bun':
			return 'bun@1.5.0';
		case 'pnpm':
			return 'pnpm@10.0.0+sha256.abc';
		case 'npm':
			return 'npm@11.0.0';
		case 'yarn':
			return 'yarn@4.5.0';
	}
};

const currentLockfiles = (): readonly string[] => [
	...(hasBunLock ? [LOCKFILE_NAMES[0]] : []),
	...(hasPnpmLock ? [LOCKFILE_NAMES[1]] : []),
	...(hasNpmLock ? [LOCKFILE_NAMES[2]] : []),
	...(hasYarnLock ? [LOCKFILE_NAMES[3]] : [])
];

const isValidPm = (choice: PmChoice): choice is PackageManager =>
	choice === 'bun' || choice === 'pnpm' || choice === 'npm' || choice === 'yarn';

const expectedPm = (): PackageManager => {
	if (isValidPm(overrideChoice)) return overrideChoice;
	if (isValidPm(fieldChoice)) return fieldChoice;
	if (hasBunLock) return 'bun';
	if (hasPnpmLock) return 'pnpm';
	if (hasNpmLock) return 'npm';
	if (hasYarnLock) return 'yarn';
	return 'bun';
};

export const switchFocus = (next: Focus) => {
	if (focus === next) return;
	focus = next;
	overrideChoice = 'none';
	fieldChoice = 'none';
	hasBunLock = false;
	hasPnpmLock = false;
	hasNpmLock = false;
	hasYarnLock = false;
	bundler = 'vite';
	aot = false;
	isBun = false;
};

export const setOverride = (choice: PmChoice) => {
	if (focus !== 'pm') return;
	overrideChoice = choice;
};

export const setPackageManagerField = (choice: PmChoice) => {
	if (focus !== 'pm') return;
	fieldChoice = choice;
};

export const toggleLockfile = (lock: LockBit) => {
	if (focus !== 'pm') return;
	if (lock === 'bun') hasBunLock = !hasBunLock;
	else if (lock === 'pnpm') hasPnpmLock = !hasPnpmLock;
	else if (lock === 'npm') hasNpmLock = !hasNpmLock;
	else hasYarnLock = !hasYarnLock;
};

export const setBuildConfig = (nextBundler: BundlerKind, nextAot: boolean, nextIsBun: boolean) => {
	if (focus !== 'build') return;
	bundler = nextBundler;
	aot = nextAot;
	isBun = nextIsBun;
};

/** `detectPackageManager` obeys exact 4-tier precedence and returns matching non-empty install commands. */
export const packageManagerPrecedenceExact = () => {
	if (focus !== 'pm') return true;
	const spec = detectPackageManager({
		override: rawOverride(overrideChoice),
		packageManagerField: rawField(fieldChoice),
		lockfiles: currentLockfiles()
	});
	const expected = expectedPm();
	if (spec.pm !== expected) return false;
	if (spec.frozenInstallArgs.length === 0 || spec.installArgs.length === 0) return false;
	if (expected === 'npm') return spec.frozenInstallArgs[0] === 'ci';
	if (expected === 'yarn')
		return spec.frozenInstallArgs[0] === 'install' && spec.frozenInstallArgs[1] === '--immutable';
	return (
		spec.frozenInstallArgs[0] === 'install' && spec.frozenInstallArgs[1] === '--frozen-lockfile'
	);
};

/** Lockfile detection is deterministic regardless of directory listing order. */
export const packageManagerOrderIndependent = () => {
	if (focus !== 'pm') return true;
	const forward = currentLockfiles();
	const reversed = [...forward].reverse();
	const a = detectPackageManager({
		override: rawOverride(overrideChoice),
		packageManagerField: rawField(fieldChoice),
		lockfiles: forward
	});
	const b = detectPackageManager({
		override: rawOverride(overrideChoice),
		packageManagerField: rawField(fieldChoice),
		lockfiles: reversed
	});
	return (
		a.pm === b.pm &&
		a.frozenInstallArgs.join('\0') === b.frozenInstallArgs.join('\0') &&
		a.installArgs.join('\0') === b.installArgs.join('\0')
	);
};

/** `resolveBuildToolchain` permits `vite` anywhere, gates `--bundler=bun` and `--aot` strictly to Bun, and explains refusals. */
export const buildToolchainSoundness = () => {
	if (focus !== 'build') return true;
	const decision = resolveBuildToolchain({ bundler, aot, isBun });
	const requiresBun = bundler === 'bun' || aot;
	if (requiresBun && !isBun) {
		return !decision.ok && decision.message.length > 0;
	}
	return decision.ok && decision.bundler === bundler && decision.emitAot === aot;
};
