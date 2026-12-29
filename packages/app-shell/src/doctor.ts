import { Console, Effect, FileSystem, Path, Schema } from 'effect';
import { createRequire } from 'node:module';
import { loadApp } from './config.ts';
import { NATIVE_PACKAGES } from './generate.ts';
import { AppShellFailure, probe } from './process.ts';
import { ANDROID_SIGNING, APP_STORE_CONNECT, env, GOOGLE_PLAY } from './release.ts';

type CheckBase = {
	readonly name: string;
	readonly level: 'required' | 'release';
};
/** `required` blocks `generate` / `run`; `release` blocks `build` / `deploy` only. */
type Check =
	| (CheckBase & { readonly status: 'ok' })
	| (CheckBase & { readonly status: 'missing'; readonly problem: string });

const Version = Schema.Struct({ version: Schema.String });

const isModuleNotFound = (error: unknown): boolean =>
	typeof error === 'object' &&
	error !== null &&
	'code' in error &&
	error.code === 'MODULE_NOT_FOUND';

/** What this machine and environment lack for the app in `appDir`, printed as a checklist. */
export const doctor = Effect.fn('AppShell.doctor')(function* (appDir: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const checks: Array<Check> = [];
	const check = (name: string, level: Check['level'], problem: string | undefined) =>
		checks.push(
			problem === undefined
				? { status: 'ok', name, level }
				: { status: 'missing', name, level, problem }
		);

	const config = yield* loadApp(appDir).pipe(Effect.result);
	check(
		'norbital.app config',
		'required',
		config._tag === 'Failure' ? config.failure.message : undefined
	);

	const resolve = createRequire(path.join(appDir, 'package.json'));
	for (const [name, expected] of Object.entries(NATIVE_PACKAGES)) {
		const resolved = yield* Effect.try({
			try: () => resolve.resolve(`${name}/package.json`),
			catch: (error) => error
		}).pipe(Effect.result);
		if (resolved._tag === 'Failure') {
			check(
				name,
				'required',
				isModuleNotFound(resolved.failure)
					? `not installed; add "${name}": "${expected}" to package.json and install`
					: `could not resolve package.json: ${resolved.failure instanceof Error ? resolved.failure.message : String(resolved.failure)}`
			);
			continue;
		}
		const manifest = yield* fs
			.readFileString(resolved.success)
			.pipe(
				Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Version))),
				Effect.result
			);
		check(
			name,
			'required',
			manifest._tag === 'Failure'
				? `could not read ${resolved.success}: ${manifest.failure.message}`
				: manifest.success.version === expected
					? undefined
					: `${manifest.success.version} installed, the templates are built for ${expected}`
		);
	}

	const macOS = process.platform === 'darwin';
	check(
		'macOS (sips, Xcode)',
		'required',
		macOS ? undefined : 'generate renders icons with sips and iOS builds need Xcode'
	);
	if (macOS) {
		check(
			'Xcode',
			'required',
			(yield* probe('xcodebuild', ['-version'], appDir)) === undefined
				? 'install Xcode, then `sudo xcode-select -s /Applications/Xcode.app`'
				: undefined
		);
		check(
			'iOS simulator',
			'required',
			(yield* probe('xcrun', ['simctl', 'list', 'runtimes'], appDir))?.includes('iOS') === true
				? undefined
				: 'install an iOS simulator runtime (Xcode → Settings → Components)'
		);
	}
	const java = yield* probe('java', ['-version'], appDir);
	const javaMajor = Number(/version "(\d+)/.exec(java ?? '')?.[1] ?? 0);
	check(
		'Java 21+',
		'required',
		javaMajor >= 21 ? undefined : 'install JDK 21 (Android Studio bundles one; set JAVA_HOME)'
	);
	const sdk = (yield* env('ANDROID_HOME')) ?? (yield* env('ANDROID_SDK_ROOT'));
	check(
		'Android SDK',
		'required',
		sdk !== undefined && (yield* fs.exists(sdk))
			? undefined
			: 'install the Android SDK and set ANDROID_HOME'
	);

	const credentials = Effect.fn('AppShell.doctor.credentials')(function* (
		name: string,
		names: ReadonlyArray<string>,
		files: ReadonlyArray<string>
	) {
		const missing: Array<string> = [];
		for (const variable of names) {
			const value = yield* env(variable);
			if (value === undefined) missing.push(variable);
			else if (files.includes(variable) && !(yield* fs.exists(value)))
				missing.push(`${variable} (no file at ${value})`);
		}
		check(name, 'release', missing.length === 0 ? undefined : `set ${missing.join(', ')}`);
	});
	yield* credentials('App Store Connect API key (deploy ios)', APP_STORE_CONNECT, [
		'APP_STORE_CONNECT_KEY_FILE'
	]);
	yield* credentials('Android upload key (build/deploy android)', ANDROID_SIGNING, [
		'ANDROID_KEYSTORE_FILE'
	]);
	yield* credentials('Google Play service account (deploy android)', GOOGLE_PLAY, [
		'GOOGLE_PLAY_SERVICE_ACCOUNT_FILE'
	]);

	for (const item of checks)
		yield* Console.log(
			item.status === 'ok'
				? `ok    ${item.name}`
				: `${item.level === 'required' ? 'MISS' : 'miss'}  ${item.name}: ${item.problem}`
		);
	const blocking = checks.filter((item) => item.level === 'required' && item.status === 'missing');
	if (blocking.length > 0)
		return yield* new AppShellFailure({ message: `${blocking.length} required checks failed` });
});
