// Direct-import formal verification of production `toolchain.kernel.ts`.
// Exhaustively verifies 4-tier package-manager precedence and lockfile-order independence. The lockfile names and the
// install commands are each manager's own, written here and not read from the kernel.
import { LOCKFILE_NAMES, detectPackageManager, type PackageManager } from './toolchain.kernel.ts';

type PmChoice = 'none' | 'bun' | 'pnpm' | 'npm' | 'yarn' | 'unknown';
type LockBit = 'bun' | 'pnpm' | 'npm' | 'yarn';

let overrideChoice: PmChoice = 'none';
let fieldChoice: PmChoice = 'none';
let hasBunLock = false;
let hasPnpmLock = false;
let hasNpmLock = false;
let hasYarnLock = false;
/** The row of the tables below; they are walked beside one workspace alone, which says nothing about them. */
let row = 0;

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
	...(hasBunLock ? ['bun.lock'] : []),
	...(hasPnpmLock ? ['pnpm-lock.yaml'] : []),
	...(hasNpmLock ? ['package-lock.json'] : []),
	...(hasYarnLock ? ['yarn.lock'] : [])
];

/** The command that installs exactly what the lockfile holds; every manager installs anew with `install`. */
const FROZEN: Readonly<Record<PackageManager, string>> = {
	bun: 'install --frozen-lockfile',
	pnpm: 'install --frozen-lockfile',
	npm: 'ci',
	yarn: 'install --immutable'
};

/** How a name may be written, and the manager it is. Anything else is no name, so the next choice decides. */
const WRITTEN: readonly (readonly [raw: string, manager: PackageManager | undefined])[] = [
	['npm', 'npm'],
	['  NPM ', 'npm'],
	['Yarn@4.5.0', 'yarn'],
	['pnpm@', 'pnpm'],
	['npm@11@12', 'npm'],
	['', undefined],
	['   ', undefined],
	['@', undefined],
	['@npm', undefined],
	['npmx', undefined],
	['npm 11', undefined],
	['deno', undefined]
];

/** The files of a folder, and the manager they decide for: another file than the four decides nothing. */
const FOLDERS: readonly (readonly [files: readonly string[], manager: PackageManager])[] = [
	[['bun.lockb', 'yarn.lock.bak', 'package.json'], 'bun'],
	[['package.json', 'yarn.lock'], 'yarn']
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

export const setOverride = (choice: PmChoice) => {
	overrideChoice = choice;
	row = 0;
};

export const setPackageManagerField = (choice: PmChoice) => {
	fieldChoice = choice;
	row = 0;
};

export const toggleLockfile = (lock: LockBit) => {
	if (lock === 'bun') hasBunLock = !hasBunLock;
	else if (lock === 'pnpm') hasPnpmLock = !hasPnpmLock;
	else if (lock === 'npm') hasNpmLock = !hasNpmLock;
	else hasYarnLock = !hasYarnLock;
	row = 0;
};

export const readNextRow = () => {
	overrideChoice = 'none';
	fieldChoice = 'none';
	hasBunLock = false;
	hasPnpmLock = false;
	hasNpmLock = false;
	hasYarnLock = false;
	if (row < WRITTEN.length - 1) row += 1;
};

/** `detectPackageManager` obeys exact 4-tier precedence and returns matching non-empty install commands. */
export const packageManagerPrecedenceExact = () => {
	const spec = detectPackageManager({
		override: rawOverride(overrideChoice),
		packageManagerField: rawField(fieldChoice),
		lockfiles: currentLockfiles()
	});
	const expected = expectedPm();
	if (spec.pm !== expected) return false;
	return (
		spec.frozenInstallArgs.join(' ') === FROZEN[expected] &&
		spec.installArgs.join(' ') === 'install'
	);
};

/** A manager is known by its name however it is written, and a name that is none leaves the lockfile to decide. */
export const aManagerIsKnownByItsName = () => {
	const [raw, manager] = WRITTEN[row] ?? [];
	return (
		raw !== undefined &&
		detectPackageManager({ override: raw, packageManagerField: 'pnpm', lockfiles: [] }).pm ===
			(manager ?? 'pnpm') &&
		detectPackageManager({ packageManagerField: raw, lockfiles: ['yarn.lock'] }).pm ===
			(manager ?? 'yarn')
	);
};

/** Only the four managers' own lockfiles are looked for, and another file decides nothing. */
export const onlyKnownLockfilesDecide = () => {
	const [files, manager] = FOLDERS[row % FOLDERS.length] ?? [];
	return (
		LOCKFILE_NAMES.join() === 'bun.lock,pnpm-lock.yaml,package-lock.json,yarn.lock' &&
		files !== undefined &&
		detectPackageManager({ lockfiles: files }).pm === manager
	);
};

/** Lockfile detection is deterministic regardless of directory listing order. */
export const packageManagerOrderIndependent = () => {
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
