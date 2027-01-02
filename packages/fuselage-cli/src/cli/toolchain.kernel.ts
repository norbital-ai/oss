// Pure zero-dependency toolchain resolution kernel for `fuselage` CLI: package-manager detection across Bun/pnpm/npm/Yarn.
// Directly imported by `build.ts`, `templates.ts`, `artifact/index.ts`, and `toolchain.verify.tla.ts`.

export const LOCKFILE_NAMES = [
	'bun.lock',
	'pnpm-lock.yaml',
	'package-lock.json',
	'yarn.lock'
] as const;

export type LockfileName = (typeof LOCKFILE_NAMES)[number];
export type PackageManager = 'bun' | 'pnpm' | 'npm' | 'yarn';

export type PackageManagerSpec = Readonly<{
	readonly pm: PackageManager;
	readonly frozenInstallArgs: readonly string[];
	readonly installArgs: readonly string[];
}>;

const SPECS: Readonly<Record<PackageManager, PackageManagerSpec>> = {
	bun: {
		pm: 'bun',
		frozenInstallArgs: ['install', '--frozen-lockfile'],
		installArgs: ['install']
	},
	pnpm: {
		pm: 'pnpm',
		frozenInstallArgs: ['install', '--frozen-lockfile'],
		installArgs: ['install']
	},
	npm: {
		pm: 'npm',
		frozenInstallArgs: ['ci'],
		installArgs: ['install']
	},
	yarn: {
		pm: 'yarn',
		frozenInstallArgs: ['install', '--immutable'],
		installArgs: ['install']
	}
};

const LOCKFILE_TO_PM: Readonly<Record<LockfileName, PackageManager>> = {
	'bun.lock': 'bun',
	'pnpm-lock.yaml': 'pnpm',
	'package-lock.json': 'npm',
	'yarn.lock': 'yarn'
};

const parsePackageManager = (raw: string | undefined): PackageManager | undefined => {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim().toLowerCase();
	if (trimmed === '') return undefined;
	const at = trimmed.indexOf('@');
	const name = at === -1 ? trimmed : trimmed.slice(0, at);
	if (name === 'bun' || name === 'pnpm' || name === 'npm' || name === 'yarn') return name;
	return undefined;
};

/**
 * Resolves the workspace's package manager and install arguments.
 * Precedence: explicit override → `packageManager` field → existing lockfile (`LOCKFILE_NAMES` order) → `'bun'`.
 */
export const detectPackageManager = (input: {
	readonly override?: string | undefined;
	readonly packageManagerField?: string | undefined;
	readonly lockfiles: readonly string[];
}): PackageManagerSpec => {
	const fromOverride = parsePackageManager(input.override);
	if (fromOverride !== undefined) return SPECS[fromOverride];

	const fromField = parsePackageManager(input.packageManagerField);
	if (fromField !== undefined) return SPECS[fromField];

	for (const lockfile of LOCKFILE_NAMES) {
		if (input.lockfiles.includes(lockfile)) return SPECS[LOCKFILE_TO_PM[lockfile]];
	}

	return SPECS.bun;
};
