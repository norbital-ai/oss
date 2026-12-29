import {
	Config,
	Console,
	Effect,
	FileSystem,
	Option,
	Path,
	Redacted,
	Schema,
	Stream
} from 'effect';
import { Command, Flag } from 'effect/cli';
import { ChildProcess } from 'effect/process';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { FIRST_PARTY_BUNFIG } from '@norbital-ai/host-api';
import { TemplateSource } from '../compiler/template.ts';
import { read_artifact } from '@norbital-ai/fuselage/artifact';
import { ReleaseJson, schemaSql } from '../compiler/artifact/index.ts';
import {
	LOCKFILE_NAMES,
	detectPackageManager,
	type LockfileName,
	type PackageManager
} from './toolchain.kernel.ts';

const LOCKFILE_BY_PM: Readonly<Record<PackageManager, LockfileName>> = {
	bun: 'bun.lock',
	pnpm: 'pnpm-lock.yaml',
	npm: 'package-lock.json',
	yarn: 'yarn.lock'
};

const templateMetadataFile = 'norbital.template.json';
/** What repo verbs read of any template, whatever Fuselage release it pins: its directory, handle and Fuselage pin. */
export type Template = {
	slug: string;
	handle: string;
	directory: string;
	path: string;
	/** its `@norbital-ai/fuselage` pin, '' when it declares none */
	fuselage: string;
};
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const localDependency = /^(?:workspace|catalog|file|link|portal):/;
const Strings = Schema.Record(Schema.String, Schema.String);
const Package = Schema.Struct({
	private: Schema.optionalKey(Schema.Boolean),
	packageManager: Schema.optionalKey(Schema.String),
	scripts: Schema.optionalKey(Strings),
	dependencies: Schema.optionalKey(Strings),
	devDependencies: Schema.optionalKey(Strings),
	optionalDependencies: Schema.optionalKey(Strings),
	peerDependencies: Schema.optionalKey(Strings)
});
export class TemplateError extends Schema.TaggedError<TemplateError>()('TemplateError', {
	message: Schema.String
}) {}
const fail = (message: string) => Effect.fail(new TemplateError({ message }));
const json = <A>(schema: Schema.Decoder<A>, file: string) =>
	Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
		Effect.mapError((error) => new TemplateError({ message: `${file}: ${error.message}` }))
	);
/** The manifest field every Fuselage release keeps; the rest of the shape belongs to the template's own release. */
const Handle = Schema.Struct({ key: Schema.String });
/** The Fuselage release this CLI ships with: fuselage-cli and fuselage share one version. */
const release = json(
	Schema.Struct({ version: Schema.String }),
	fileURLToPath(new URL('../../package.json', import.meta.url))
).pipe(Effect.map((manifest) => manifest.version));
const environment = Config.all({
	PATH: Config.String('PATH'),
	HOME: Config.option(Config.String('HOME')),
	TMPDIR: Config.option(Config.String('TMPDIR')),
	CI: Config.option(Config.String('CI')),
	SSH_AUTH_SOCK: Config.option(Config.String('SSH_AUTH_SOCK')),
	GIT_SSH_COMMAND: Config.option(Config.String('GIT_SSH_COMMAND'))
}).pipe(
	Effect.map((config) => ({
		PATH: config.PATH,
		HOME: Option.getOrUndefined(config.HOME),
		TMPDIR: Option.getOrUndefined(config.TMPDIR),
		CI: Option.getOrUndefined(config.CI),
		SSH_AUTH_SOCK: Option.getOrUndefined(config.SSH_AUTH_SOCK),
		GIT_SSH_COMMAND: Option.getOrUndefined(config.GIT_SSH_COMMAND)
	}))
);
export const run = Effect.fn('fuselage.templatesProcess')(function* (
	command: string,
	args: readonly string[],
	/** `extendEnv` hands the child this process's whole environment, as another release's CLI needs it. */
	options: { cwd?: string; extendEnv?: boolean } = {}
) {
	const env = yield* environment;
	return yield* Effect.scoped(
		Effect.gen(function* () {
			const handle = yield* ChildProcess.make(command, args, {
				cwd: options.cwd ?? process.cwd(),
				env,
				extendEnv: options.extendEnv ?? false
			});
			const [stdout, stderr, code] = yield* Effect.all(
				[
					Stream.mkString(Stream.decodeText(handle.stdout)),
					Stream.mkString(Stream.decodeText(handle.stderr)),
					handle.exitCode
				],
				{ concurrency: 3 }
			);
			if (code !== 0)
				return yield* fail(
					`${command} ${args.join(' ')} failed${[stdout, stderr].filter(Boolean).length ? `:\n${[stdout, stderr].filter(Boolean).join('\n').split('\n').slice(-80).join('\n')}` : ''}`
				);
			return stdout.trim();
		})
	);
});
/** The first-party registry and its token, if any. */
const registryAccess = Effect.gen(function* () {
	const registry = (yield* Config.String('NORBITAL_PACKAGE_REGISTRY').pipe(
		Config.withDefault('https://npm.pkg.github.com')
	)).trim();
	const token = yield* Config.option(Config.Redacted('NODE_AUTH_TOKEN'));
	return {
		registry,
		token:
			Option.isSome(token) && Redacted.value(token.value).trim() !== ''
				? Redacted.value(token.value).trim()
				: undefined
	};
});
const registryConfiguration = Effect.gen(function* () {
	const { registry, token } = yield* registryAccess;
	const lines = [`@norbital-ai:registry=${registry}`];
	if (token !== undefined) lines.push(`//${new URL(registry).host}/:_authToken=${token}`);
	return `${lines.join('\n')}\n`;
});
export const discoverTemplates = Effect.fn('fuselage.discoverTemplates')(function* (
	root: string = process.cwd(),
	filter?: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const templates: Template[] = [];
	for (const slug of (yield* fs.readDirectory(root)).sort()) {
		if (slug.startsWith('.')) continue;
		const directory = path.join(root, slug);
		if (
			(yield* fs.stat(directory)).type !== 'Directory' ||
			!(yield* fs.exists(path.join(directory, templateMetadataFile)))
		)
			continue;
		if (!slugPattern.test(slug)) return yield* fail(`Invalid template directory name: ${slug}`);
		const { key } = yield* json(Handle, path.join(directory, templateMetadataFile));
		if (!/^norbital-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || key.length > 63)
			return yield* fail(`Template ${slug} has an invalid organization handle: ${key}`);
		if (templates.some((template) => template.handle === key))
			return yield* fail(`Template ${slug} repeats the handle ${key}.`);
		if (!(yield* fs.exists(path.join(directory, 'package.json'))))
			return yield* fail(`Template ${slug} has no package.json.`);
		const manifest = yield* json(Package, path.join(directory, 'package.json'));
		templates.push({
			slug,
			handle: key,
			directory,
			path: slug,
			fuselage: manifest.dependencies?.['@norbital-ai/fuselage'] ?? ''
		});
	}
	if (templates.length === 0) return yield* fail('No templates found.');
	const selected = templates.filter(
		(template) => filter === undefined || template.slug === filter || template.handle === filter
	);
	if (selected.length === 0) return yield* fail(`No template matched ${filter}.`);
	return selected;
});
const BunLock = Schema.Struct({
	packages: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.Unknown)))
});
/** bun.lock is JSON plus trailing commas. ponytail: the comma strip ignores strings; bun writes none that match. */
const bunJson = (lockfile: string) => lockfile.replace(/,(\s*[}\]])/g, '$1');
const parseBunLock = (lockfile: string) =>
	Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
		bunJson(lockfile)
	).pipe(
		Effect.flatMap((raw) =>
			Schema.decodeUnknownEffect(BunLock)(raw).pipe(Effect.map((lock) => ({ raw, lock })))
		),
		Effect.mapError((error) => new TemplateError({ message: `bun.lock: ${error.message}` }))
	);
const identity = (entry: ReadonlyArray<unknown>) => {
	const id = typeof entry[0] === 'string' ? entry[0] : '';
	const at = id.lastIndexOf('@');
	return { name: id.slice(0, at), version: id.slice(at + 1) };
};
const withPackages = (keep: (name: string) => boolean) =>
	Effect.fnUntraced(function* (lockfile: string) {
		const { raw, lock } = yield* parseBunLock(lockfile);
		return JSON.stringify(
			{
				...raw,
				packages: Object.fromEntries(
					Object.entries(lock.packages ?? {}).filter(([, entry]) => keep(identity(entry).name))
				)
			},
			null,
			2
		);
	});
/** A bun lockfile without its `@norbital-ai/*` package entries; the workspace keeps its specifiers. */
const withoutFirstParty = withPackages((name) => !name.startsWith('@norbital-ai/'));
/**
 * What a lockfile check compares: re-resolving first-party entries floats the third-party packages beneath them
 * with the registry, so those move only on a deliberate lock. The install's frozen lockfile covers their presence.
 */
export const withoutThirdParty = withPackages((name) => name.startsWith('@norbital-ai/'));
/** bun's node_modules lookup from the package at `key`: its own nest, each parent's, then the root. */
const resolveFrom = (packages: Readonly<Record<string, unknown>>, key: string, name: string) => {
	const parts = key.split('/'),
		scopes: string[] = [];
	for (let i = 0; i < parts.length; i++)
		scopes.push(parts[i]?.startsWith('@') ? `${parts[i]}/${parts[++i] ?? ''}` : (parts[i] ?? ''));
	for (let depth = scopes.length; depth >= 0; depth--) {
		const at = [...scopes.slice(0, depth), name].join('/');
		if (packages[at] !== undefined) return at;
	}
	return undefined;
};
const Meta = Schema.Struct({ peerDependencies: Schema.optionalKey(Strings) });
/** Each first-party package's exact peer pins against the version its install resolves for that peer. */
export const unsatisfiedFirstPartyPeers = Effect.fnUntraced(function* (lockfile: string) {
	const packages = (yield* parseBunLock(lockfile)).lock.packages ?? {};
	const problems: string[] = [];
	for (const [key, entry] of Object.entries(packages)) {
		const { name, version } = identity(entry);
		if (!name.startsWith('@norbital-ai/')) continue;
		const meta = Schema.decodeUnknownOption(Meta)(entry[2]);
		if (meta._tag === 'None') continue;
		for (const [peer, wanted] of Object.entries(meta.value.peerDependencies ?? {})) {
			if (!exactVersion.test(wanted)) continue;
			const at = resolveFrom(packages, key, peer),
				actual = at === undefined ? undefined : identity(packages[at] ?? []).version;
			if (actual !== undefined && actual !== wanted)
				problems.push(
					`${name}@${version} needs ${peer}@${wanted} but the install resolves ${peer}@${actual}`
				);
		}
	}
	return [...new Set(problems)];
});
/** Resolves the package manager for `directory` from explicit override, `package.json#packageManager`, or lockfiles. */
const packageManagerOf = Effect.fn('fuselage.packageManagerOf')(function* (
	directory: string,
	override?: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const pkgPath = path.join(directory, 'package.json');
	let packageManagerField: string | undefined;
	if (yield* fs.exists(pkgPath)) {
		const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(Package))(
			yield* fs.readFileString(pkgPath)
		);
		if (Option.isSome(decoded)) packageManagerField = decoded.value.packageManager;
	}
	const lockfiles: string[] = [];
	for (const name of LOCKFILE_NAMES) {
		if (yield* fs.exists(path.join(directory, name))) lockfiles.push(name);
	}
	return detectPackageManager({ override, packageManagerField, lockfiles });
});
/** A frozen install of a template's own pins, with the registry configuration only for its duration. */
const installFrozen = Effect.fn('fuselage.templateInstall')(function* (
	directory: string,
	execute: TemplateRunner = run,
	pmOverride?: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const npmrc = path.join(directory, '.npmrc');
	const credentials = yield* registryConfiguration;
	yield* Effect.acquireRelease(fs.writeFileString(npmrc, credentials), () =>
		fs.remove(npmrc).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
	);
	const { pm, frozenInstallArgs } = yield* packageManagerOf(directory, pmOverride);
	yield* execute(pm, frozenInstallArgs, { cwd: directory });
}, Effect.scoped);
/**
 * A repo verb for one template on another Fuselage release, through that release's own `fuselage`: installed from the
 * template's frozen lock and run from a root that holds only that template, so no sibling meets its schemas. The
 * root carries the repo root's registry configuration and the child this process's environment, so it
 * authenticates as this CLI does.
 */
export const delegateTemplate = Effect.fn('fuselage.templatesDelegate')(function* (
	template: Template,
	args: readonly string[],
	execute: TemplateRunner = run,
	pmOverride?: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	yield* installFrozen(template.directory, execute, pmOverride).pipe(
		Effect.catchTag('TemplateError', (error) =>
			fail(
				args[0] === 'lock'
					? `${template.slug}: delegating to Fuselage ${template.fuselage} needs the existing lock to install unchanged. For a Fuselage version move, update the repository's @norbital-ai/fuselage-cli to ${template.fuselage} first, then rerun lock.\n${error.message}`
					: error.message
			)
		)
	);
	const root = yield* fs.makeTempDirectoryScoped({ prefix: `norbital-delegate-${template.slug}-` });
	yield* fs.symlink(template.directory, path.join(root, template.slug));
	for (const file of ['.npmrc', 'bunfig.toml']) {
		const source = path.join(path.dirname(template.directory), file);
		if (yield* fs.exists(source)) yield* fs.symlink(source, path.join(root, file));
	}
	const output = yield* execute(
		path.join(template.directory, 'node_modules', '.bin', 'fuselage'),
		['templates', ...args, `--filter=${template.slug}`],
		{ cwd: root, extendEnv: true }
	);
	if (output) yield* Console.log(output);
	return output;
}, Effect.scoped);
export type TemplateDelegate = (
	template: Template,
	args: readonly string[]
) => ReturnType<typeof delegateTemplate>;
/** Templates on this CLI's release (or on no exact release, for check to name) and those pinning another. */
const byRelease = Effect.fnUntraced(function* (templates: readonly Template[]) {
	const own = yield* release;
	const foreign = (template: Template) =>
		template.fuselage !== own && exactVersion.test(template.fuselage);
	return {
		own: templates.filter((template) => !foreign(template)),
		foreign: templates.filter(foreign)
	};
});

export const checkTemplates = Effect.fn('fuselage.templatesCheck')(function* (
	root: string = process.cwd(),
	filter?: string,
	delegate: TemplateDelegate = delegateTemplate,
	pmOverride?: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const all = yield* discoverTemplates(root);
	const selected = filter === undefined ? all : yield* discoverTemplates(root, filter);
	const { own, foreign } = yield* byRelease(selected);
	for (const template of foreign)
		yield* delegate(template, [
			'check',
			...(pmOverride === undefined ? [] : [`--pm=${pmOverride}`])
		]);
	for (const template of own) {
		yield* json(TemplateSource, path.join(template.directory, templateMetadataFile));
		const manifest = yield* json(Package, path.join(template.directory, 'package.json'));
		if (manifest.private !== true)
			return yield* fail(`Template ${template.slug} must remain a private application package.`);
		for (const name of ['build', 'verify'])
			if (!manifest.scripts?.[name]?.trim())
				return yield* fail(`Template ${template.slug} needs a ${name} script.`);
		if (yield* fs.exists(path.join(template.directory, 'tests')))
			return yield* fail(
				`Template ${template.slug} still has a legacy tests/ directory; replace traditional workspace tests with src/service/**/+verify.tla.ts and fuselage verify.`
			);
		for (const cfg of ['vitest.config.ts', 'vitest.config.js', 'vitest.config.mts']) {
			if (yield* fs.exists(path.join(template.directory, cfg)))
				return yield* fail(
					`Template ${template.slug} still has legacy ${cfg}; workspace tests are replaced by fuselage verify.`
				);
		}
		if (!exactVersion.test(manifest.dependencies?.['@norbital-ai/fuselage'] ?? ''))
			return yield* fail(
				`Template ${template.slug} must pin @norbital-ai/fuselage to an exact version.`
			);
		// registry credentials are written for one install and removed (`installFrozen`); a template commits none
		if (yield* fs.exists(path.join(template.directory, '.npmrc')))
			return yield* fail(`${template.slug}: .npmrc has no place in a template.`);
		for (const section of [
			'dependencies',
			'devDependencies',
			'optionalDependencies',
			'peerDependencies'
		] as const)
			for (const [name, version] of Object.entries(manifest[section] ?? {})) {
				if (localDependency.test(version))
					return yield* fail(
						`Template ${template.slug} cannot project ${section}.${name} with local protocol ${version}.`
					);
				if (name.startsWith('@norbital-ai/') && !exactVersion.test(version))
					return yield* fail(
						`${template.slug} depends on ${name}@${version} but does not exactly pin it`
					);
			}
		let existingLock: LockfileName | undefined;
		for (const candidate of LOCKFILE_NAMES) {
			if (yield* fs.exists(path.join(template.directory, candidate))) {
				existingLock = candidate;
				break;
			}
		}
		if (existingLock === undefined) {
			const { pm } = yield* packageManagerOf(template.directory, pmOverride);
			return yield* fail(`${template.slug}: missing ${LOCKFILE_BY_PM[pm]}`);
		}
		if (existingLock === 'bun.lock') {
			const problems = yield* unsatisfiedFirstPartyPeers(
				yield* fs.readFileString(path.join(template.directory, existingLock))
			);
			if (problems.length)
				return yield* fail(
					`Template ${template.slug} does not satisfy first-party peer pins:\n  ${problems.join('\n  ')}`
				);
		}
		const forbidden = [
			'seed_bank',
			...all
				.filter((other) => other.slug !== template.slug)
				.flatMap((other) => [`templates/${other.slug}`, `../${other.slug}`, `../../${other.slug}`])
		];
		for (const folder of ['src']) {
			const dir = path.join(template.directory, folder);
			if (!(yield* fs.exists(dir))) continue;
			for (const name of yield* fs.readDirectory(dir, { recursive: true })) {
				if (
					!/\.(?:[cm]?[jt]sx?|svelte)$/.test(name) ||
					name
						.split(path.sep)
						.some((segment) => ['node_modules', '.git', '.norbital', 'build'].includes(segment))
				)
					continue;
				const file = path.join(dir, name);
				if ((yield* fs.stat(file)).type !== 'File') continue;
				const source = (yield* fs.readFileString(file))
					.replace(/\/\*[\s\S]*?\*\//g, '')
					.replace(/(^|[^:])\/\/.*$/gm, '$1');
				for (const match of source.matchAll(
					/(?:\b(?:import|export)[^;]*?\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"]+)['"]/g
				)) {
					const specifier = (match[1] ?? '').replaceAll('\\', '/');
					if (
						specifier.startsWith('apps/') ||
						specifier.includes('/apps/') ||
						forbidden.some(
							(fragment) =>
								specifier === fragment ||
								specifier.startsWith(`${fragment}/`) ||
								specifier.includes(`/${fragment}/`) ||
								specifier.endsWith(`/${fragment}`)
						)
					)
						return yield* fail(`${template.slug} ${name} -> ${specifier}`);
				}
			}
		}
		for (const value of [
			...Object.values(manifest.dependencies ?? {}),
			...Object.values(manifest.devDependencies ?? {}),
			...Object.values(manifest.scripts ?? {})
		])
			if (
				['file:../../oss', 'file:../oss', 'file:.yalc', 'node ../../oss'].some((fragment) =>
					value.includes(fragment)
				)
			)
				return yield* fail(
					`${template.slug} package.json contains forbidden local dependency: ${value}`
				);
		if (yield* fs.exists(path.join(template.directory, '.norbital', 'migrations')))
			return yield* fail(
				`${template.slug}: committed migrations belong in migrations/, beside src/`
			);
		const artifactDir = path.join(template.directory, '.norbital', 'bundle');
		if (yield* fs.exists(artifactDir)) {
			const sql = (yield* fs.readDirectory(artifactDir)).filter((file) => file.endsWith('.sql'));
			if (sql.length !== 1 || sql[0] !== 'schema.sql')
				return yield* fail(`${template.slug}: the artifact holds one generated initial schema`);
			const artifact = yield* read_artifact(artifactDir);
			if (
				(yield* fs.readFileString(path.join(artifactDir, 'schema.sql'))) !==
				(yield* schemaSql(artifact.manifest))
			)
				return yield* fail(
					`${template.slug}: generated schema differs from the native initial plan`
				);
		}
	}
	yield* Console.log(`Validated ${selected.length} template declarations.`);
});
export type TemplateRunner = (
	command: string,
	args: readonly string[],
	options?: { cwd?: string; extendEnv?: boolean }
) => Effect.Effect<
	string,
	| Effect.Error<ReturnType<typeof run>>
	| Effect.Error<ReturnType<FileSystem.FileSystem['readFileString']>>,
	Effect.Services<ReturnType<typeof run>> | FileSystem.FileSystem | Path.Path
>;
export const resolveLockfile = Effect.fn('fuselage.resolveTemplateLock')(function* (
	template: Template,
	execute: TemplateRunner = run,
	/** One run's store and metadata cache, shared by its templates: fresh per run, fetched once instead of per template. */
	shared?: string,
	pmOverride?: string
) {
	return yield* Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const { pm } = yield* packageManagerOf(template.directory, pmOverride);
			const lockName = LOCKFILE_BY_PM[pm];
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: `norbital-lock-${template.slug}-` });
			for (const file of ['package.json', 'bunfig.toml'])
				if (yield* fs.exists(path.join(template.directory, file)))
					yield* fs.copyFile(path.join(template.directory, file), path.join(dir, file));
			// first-party entries always re-resolve from the registry: a version republished under the same number keeps
			// its locked integrity otherwise, and the stale lock surfaces only when a host installs it
			const committed = path.join(template.directory, lockName);
			if (pm === 'bun' && (yield* fs.exists(committed)))
				yield* fs.writeFileString(
					path.join(dir, lockName),
					yield* withoutFirstParty(yield* fs.readFileString(committed))
				);
			else if (yield* fs.exists(committed)) yield* fs.copyFile(committed, path.join(dir, lockName));
			yield* fs.writeFileString(path.join(dir, '.npmrc'), yield* registryConfiguration);
			const lockArgs =
				pm === 'bun'
					? [
							'install',
							'--lockfile-only',
							'--ignore-scripts',
							`--cache-dir=${path.join(shared ?? dir, '.bun-cache')}`
						]
					: pm === 'pnpm'
						? ['install', '--lockfile-only', '--ignore-scripts']
						: pm === 'npm'
							? ['install', '--package-lock-only', '--ignore-scripts']
							: ['install', '--mode=update-lockfile'];
			yield* execute(pm, lockArgs, { cwd: dir });
			if (!(yield* fs.exists(path.join(dir, lockName))))
				return yield* fail(`Resolving ${template.slug} produced no ${lockName}.`);
			return yield* fs.readFileString(path.join(dir, lockName));
		})
	);
});
const Toolchain = Schema.Struct({
	firstParty: Schema.Struct({
		dependencies: Schema.Array(Schema.String),
		devDependencies: Schema.Array(Schema.String)
	}),
	dependencies: Strings,
	devDependencies: Strings
});
const Packument = Schema.Struct({
	versions: Schema.Record(
		Schema.String,
		Schema.Struct({ dist: Schema.Struct({ tarball: Schema.String }) })
	)
});
/** The `toolchain.json` a published Fuselage release carries, read from its registry tarball. */
const publishedToolchain = Effect.fn('fuselage.publishedToolchain')(
	function* (version: string) {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const http = yield* HttpClient.HttpClient;
		const { registry, token } = yield* registryAccess;
		const get = (url: string) =>
			HttpClientRequest.get(url).pipe(
				token === undefined ? (request) => request : HttpClientRequest.bearerToken(token),
				http.execute,
				Effect.flatMap(HttpClientResponse.filterStatusOk)
			);
		const packument = yield* get(`${registry.replace(/\/$/, '')}/@norbital-ai%2ffuselage`).pipe(
			Effect.flatMap(HttpClientResponse.schemaBodyJson(Packument))
		);
		const release = packument.versions[version];
		if (release === undefined)
			return yield* fail(`@norbital-ai/fuselage@${version} is not published on ${registry}`);
		const bytes = yield* get(release.dist.tarball).pipe(
			Effect.flatMap((response) => response.arrayBuffer)
		);
		const dir = yield* fs.makeTempDirectoryScoped({ prefix: `norbital-fuselage-${version}-` });
		yield* fs.writeFile(path.join(dir, 'fuselage.tgz'), new Uint8Array(bytes));
		yield* run('tar', ['-xzf', 'fuselage.tgz', 'package/toolchain.json'], { cwd: dir });
		return yield* json(Toolchain, path.join(dir, 'package', 'toolchain.json'));
	},
	Effect.scoped,
	Effect.provide(FetchHttpClient.layer),
	Effect.catchTags({
		HttpClientError: (error) => fail(`fetching @norbital-ai/fuselage: ${error.message}`),
		SchemaError: (error) => fail(`@norbital-ai/fuselage packument: ${error.message}`)
	})
);
/**
 * A template's toolchain: the `toolchain.json` its own exact `@norbital-ai/fuselage` pin publishes (exact third-party
 * versions; first-party packages at that release's version), read from its installed Fuselage at that pin, else fetched
 * for that exact release. Templates on different Fuselage releases each get their own release's set.
 */
const toolchainOf = Effect.fn('fuselage.templateToolchain')(function* (template: Template) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const version = template.fuselage;
	if (!exactVersion.test(version))
		return yield* fail(
			`Template ${template.slug} must pin @norbital-ai/fuselage to an exact version.`
		);
	const installed = path.join(template.directory, 'node_modules', '@norbital-ai', 'fuselage');
	const local =
		(yield* fs.exists(path.join(installed, 'toolchain.json'))) &&
		(yield* json(Schema.Struct({ version: Schema.String }), path.join(installed, 'package.json')))
			.version === version;
	const set = local
		? yield* json(Toolchain, path.join(installed, 'toolchain.json'))
		: yield* publishedToolchain(version);
	const pinned = (names: ReadonlyArray<string>) =>
		Object.fromEntries(names.map((name) => [name, version]));
	return {
		version,
		dependencies: { ...pinned(set.firstParty.dependencies), ...set.dependencies },
		devDependencies: { ...pinned(set.firstParty.devDependencies), ...set.devDependencies }
	};
});
/** A template's package.json with the toolchain written in: each toolchain package in its section, at its version. */
const withToolchain = Effect.fnUntraced(function* (
	slug: string,
	text: string,
	set: Effect.Success<ReturnType<typeof toolchainOf>>
) {
	const raw = yield* Schema.decodeUnknownEffect(
		Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
	)(text).pipe(
		Effect.mapError((error) => new TemplateError({ message: `${slug}: ${error.message}` }))
	);
	const manifest = yield* Schema.decodeUnknownEffect(Package)(raw).pipe(
		Effect.mapError((error) => new TemplateError({ message: `${slug}: ${error.message}` }))
	);
	const section = (
		wanted: Record<string, string>,
		other: Record<string, string>,
		current: Record<string, string> = {}
	) => ({
		...Object.fromEntries(Object.entries(current).filter(([name]) => !(name in other))),
		...wanted
	});
	return `${JSON.stringify(
		{
			...raw,
			dependencies: section(set.dependencies, set.devDependencies, manifest.dependencies),
			devDependencies: section(set.devDependencies, set.dependencies, manifest.devDependencies)
		},
		null,
		'\t'
	)}\n`;
});
export const lockTemplates = Effect.fn('fuselage.templatesLock')(function* (
	options: { root?: string; filter?: string; check: boolean; pm?: string },
	delegate: TemplateDelegate = delegateTemplate
) {
	return yield* Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const root = options.root ?? process.cwd();
			const { own: templates, foreign } = yield* byRelease(
				yield* discoverTemplates(root, options.filter)
			);
			for (const template of foreign)
				yield* delegate(template, [
					'lock',
					...(options.check ? ['--check'] : []),
					...(options.pm === undefined ? [] : [`--pm=${options.pm}`])
				]);
			const drifted: string[] = [];
			// every bunfig carries this release's first-party set; the repo root's only on an unfiltered run, so a
			// delegated release (filtered, its root a link to this one's) never writes it
			const bunfig = Effect.fnUntraced(function* (file: string, label: string) {
				const current = (yield* fs.exists(file)) ? yield* fs.readFileString(file) : undefined;
				if (current === FIRST_PARTY_BUNFIG) return;
				if (options.check) drifted.push(`${label}: bunfig.toml differs from FIRST_PARTY_BUNFIG`);
				else yield* fs.writeFileString(file, FIRST_PARTY_BUNFIG);
			});
			const rootPm = (yield* packageManagerOf(root, options.pm)).pm;
			if (options.filter === undefined && rootPm === 'bun')
				yield* bunfig(path.join(root, 'bunfig.toml'), 'repo root');
			const resolution = yield* fs.makeTempDirectoryScoped({ prefix: 'norbital-lock-shared-' });
			// network-bound resolutions sharing one store and metadata cache
			yield* Effect.forEach(
				templates,
				Effect.fnUntraced(function* (template) {
					const manifestPath = path.join(template.directory, 'package.json'),
						manifest = yield* fs.readFileString(manifestPath),
						set = yield* toolchainOf(template),
						tooled = yield* withToolchain(template.slug, manifest, set);
					if (options.check && tooled !== manifest)
						drifted.push(
							`${template.slug}: package.json differs from the toolchain set of its @norbital-ai/fuselage@${set.version}`
						);
					else if (!options.check && tooled !== manifest)
						yield* fs.writeFileString(manifestPath, tooled);
					const { pm } = yield* packageManagerOf(template.directory, options.pm);
					const lockName = LOCKFILE_BY_PM[pm];
					if (pm === 'bun')
						yield* bunfig(path.join(template.directory, 'bunfig.toml'), template.slug);
					const committedPath = path.join(template.directory, lockName);
					const resolved = yield* resolveLockfile(template, run, resolution, options.pm);
					const committed = (yield* fs.exists(committedPath))
						? yield* fs.readFileString(committedPath)
						: undefined;
					if (options.check && committed === undefined)
						drifted.push(`${template.slug}: missing ${lockName}`);
					else if (
						options.check &&
						committed !== undefined &&
						(pm === 'bun'
							? (yield* withoutThirdParty(committed)) !== (yield* withoutThirdParty(resolved))
							: committed !== resolved)
					)
						drifted.push(`${template.slug}: ${lockName} does not match resolved dependencies`);
					else if (!options.check && committed !== resolved)
						yield* fs.writeFileString(committedPath, resolved);
				}),
				{ concurrency: 4, discard: true }
			);
			if (drifted.length)
				return yield* fail(
					`Template lockfiles are stale. Run \`${rootPm} run templates:lock\`.\n  ${drifted.join('\n  ')}`
				);
		})
	);
});

const inside = Effect.fnUntraced(function* (root: string, candidate: string, label: string) {
	const path = yield* Path.Path;
	const relative = path.relative(root, candidate);
	if (
		relative === '' ||
		relative === '..' ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative)
	)
		return yield* fail(`${label} escapes ${root}: ${candidate}`);
	return relative;
});
const materializeCandidate = Effect.fn('fuselage.templateProjection')(function* (
	root: string,
	template: Template,
	destination: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	if (
		(yield* fs.realPath(template.directory)) !== path.resolve(template.directory) ||
		(yield* fs.stat(template.directory)).type !== 'Directory'
	)
		return yield* fail(`Template root must be a real directory: ${template.directory}`);
	const candidates = [
		...new Set(
			(yield* run(
				'git',
				['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', template.path],
				{ cwd: root }
			)).split('\0')
		)
	].filter(Boolean);
	let copied = 0;
	for (const candidate of candidates) {
		const source = path.resolve(root, candidate);
		const relative = yield* inside(template.directory, source, 'Template candidate');
		if (!(yield* fs.exists(source))) continue;
		if ((yield* fs.realPath(source)) !== source)
			return yield* fail(`Template projection refuses symbolic link: ${source}`);
		if ((yield* fs.stat(source)).type !== 'File')
			return yield* fail(`Template projection refuses non-regular file: ${source}`);
		const target = path.resolve(destination, relative);
		yield* inside(destination, target, 'Template projection target');
		yield* fs.makeDirectory(path.dirname(target), { recursive: true });
		yield* fs.copyFile(source, target);
		copied += 1;
	}
	if (copied === 0) return yield* fail(`Template ${template.slug} has no candidate files.`);
});
/** Template directories with changes since `since` (the working tree and untracked files included); none when git
 * cannot resolve it (a first push, a rewritten history), so every template is verified. */
const changedSince = Effect.fn('fuselage.templatesChanged')(function* (
	root: string,
	since: string
) {
	const listed = yield* Effect.all([
		run('git', ['diff', '--name-only', since, '--', '.'], { cwd: root }),
		run('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root })
	]).pipe(Effect.option);
	return Option.map(
		listed,
		(outputs) =>
			new Set(
				outputs
					.join('\n')
					.split('\n')
					.filter(Boolean)
					.map((file) => file.split('/')[0])
			)
	);
});
// ponytail: a fixed bound; each template's build or projection peaks near 1 GB (the compiler, the checker), so half the
// cores, at most 3
const bound = Math.max(1, Math.min(3, Math.floor(availableParallelism() / 2)));
/**
 * Each template as a tenant receives it: its tracked files alone, installed from its frozen lock, checked,
 * formally verified (`fuselage verify`), and built once. Unfiltered, it verifies the templates changed since
 * `origin/main`.
 */
export const verifyTemplates = Effect.fn('fuselage.templatesVerify')(function* (
	root: string = process.cwd(),
	filter?: string,
	pmOverride?: string
) {
	return yield* Effect.scoped(
		Effect.gen(function* () {
			const fs = yield* FileSystem.FileSystem;
			const path = yield* Path.Path;
			const since = 'origin/main';
			const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'norbital-template-projections-' });
			const all = yield* discoverTemplates(root, filter);
			const changed = filter !== undefined ? Option.none() : yield* changedSince(root, since);
			const templates = Option.match(changed, {
				onNone: () => all,
				onSome: (paths) => all.filter((template) => paths.has(template.path))
			});
			if (templates.length < all.length)
				yield* Console.log(
					`Verifying ${templates.length} of ${all.length} templates changed since ${since} (name one to verify it alone).`
				);
			const prepare = Effect.fnUntraced(function* (template: Template) {
				const destination = path.join(dir, template.slug);
				yield* fs.makeDirectory(destination, { recursive: true });
				yield* materializeCandidate(root, template, destination);
				const failed = (label: string) =>
					Effect.mapError(
						(error: { message: string }) =>
							new TemplateError({
								message: `${template.slug} standalone ${label} failed: ${error.message}`
							})
					);
				const step = (label: string, command: string, args: readonly string[]) =>
					run(command, args, { cwd: destination }).pipe(failed(label));
				yield* installFrozen(destination, run, pmOverride).pipe(failed('install'));
				const fuselage = path.join(destination, 'node_modules', '.bin', 'fuselage');
				yield* step('check', fuselage, ['check', '.']);
				yield* step('verify', fuselage, ['verify', '.']);
				yield* step('build', fuselage, ['build', '.']);
			});
			yield* Effect.forEach(templates, prepare, { concurrency: bound, discard: true });
			for (const template of templates) {
				const artifact = path.join(dir, template.slug, '.norbital', 'release.json');
				if (!(yield* fs.exists(artifact)))
					return yield* fail(`${template.slug} fuselage build emitted no ${artifact}.`);
				yield* Console.log(`Validated clean standalone projection: ${template.slug}.`);
			}
		})
	);
});
/**
 * `fuselage templates publish --out=<dir>`: each built template's release (`.norbital/release.json`) as the objects CI
 * uploads under the release store's `releases/`: `bundle/<b>.tar.gz`, `source/<s>.tar.gz`, `seed/<p>.tar.gz` and
 * `template/<directory>/<b>.json`, named by the digests `fuselage build` recorded. `env deploy promote` names the bundle.
 */
export const publishTemplates = Effect.fn('fuselage.templatesPublish')(function* (
	options: { root?: string; out: string; filter?: string },
	delegate: TemplateDelegate = delegateTemplate
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const root = options.root ?? process.cwd(),
		out = path.resolve(root, options.out);
	const { own, foreign } = yield* byRelease(yield* discoverTemplates(root, options.filter));
	for (const template of foreign) yield* delegate(template, ['publish', `--out=${out}`]);
	for (const template of own) {
		const built = path.join(template.directory, '.norbital');
		if (!(yield* fs.exists(path.join(built, 'release.json'))))
			return yield* fail(`${template.slug} has no .norbital/release.json; run fuselage build`);
		const release = yield* json(ReleaseJson, path.join(built, 'release.json'));
		const parts: ReadonlyArray<readonly [string, string]> = [
			['bundle', release.bundle],
			['source', release.source],
			// the `test` pack is the template's own test data: built and digested, never published
			...Object.entries(release.seed)
				.filter(([pack]) => pack !== 'test')
				.map(([pack, digest]) => [`seed/${pack}`, digest] as const)
		];
		for (const [part, digest] of parts) {
			const object = path.join(out, part.startsWith('seed/') ? 'seed' : part, `${digest}.tar.gz`);
			yield* fs.makeDirectory(path.dirname(object), { recursive: true });
			if (!(yield* fs.exists(object)))
				// a part's files and directories only: macOS tar would add `._*` entries for extended attributes
				yield* run(
					'env',
					['COPYFILE_DISABLE=1', 'tar', '-czf', object, '-C', path.join(built, part), '.'],
					{
						cwd: root
					}
				);
		}
		const record = path.join(out, 'template', template.slug, `${release.bundle}.json`);
		yield* fs.makeDirectory(path.dirname(record), { recursive: true });
		yield* fs.copyFile(path.join(built, 'release.json'), record);
		yield* Console.log(`${template.slug}: bundle ${release.bundle.slice(0, 12)}`);
	}
});
const optional = (name: string) => Flag.String(name).pipe(Flag.optional);
const boolean = (name: string) => Flag.Boolean(name).pipe(Flag.withDefault(false));
const pmFlag = Flag.Literals('pm', ['bun', 'pnpm', 'npm', 'yarn']).pipe(
	Flag.optional,
	Flag.withDescription('package manager override (default: detect from packageManager or lockfile)')
);
/**
 * `fuselage templates check`: each template's repository contract: a private package with `build` and `verify` scripts, an
 * exact `@norbital-ai/fuselage` pin, no legacy `tests/` or `vitest.config.*` files, no local-protocol dependencies or
 * foreign package-manager files, a committed lockfile (with first-party peer verification on `bun.lock`), valid catalogue metadata, and committed
 * migrations under `migrations/`. A template pinning another Fuselage release is checked by that release's CLI. Run in
 * CI from the repository root. Exit 0 ok, 2 on a failed check.
 */
const checkCommand = Command.make(
	'check',
	{
		filter: optional('filter').pipe(
			Flag.withDescription('one template directory or handle; every template when absent')
		),
		pm: pmFlag
	},
	({ filter, pm }) =>
		checkTemplates(
			process.cwd(),
			Option.getOrUndefined(filter),
			delegateTemplate,
			Option.getOrUndefined(pm)
		)
);
/**
 * `fuselage templates lock`: writes each template's pinned Fuselage toolchain set (from that release's published
 * `toolchain.json`) into its `package.json`, `FIRST_PARTY_BUNFIG` into its and the repo root's `bunfig.toml` (when using Bun), and
 * re-resolves its lockfile. Run only when moving dependencies; with
 * `--check` (CI) it writes nothing and fails on drift. Exit 0 ok, 2 on drift or a failed resolution.
 */
const lockCommand = Command.make(
	'lock',
	{
		filter: optional('filter').pipe(
			Flag.withDescription('one template directory or handle; every template when absent')
		),
		check: boolean('check').pipe(
			Flag.withDescription(
				'write nothing; fail when a package.json, bunfig.toml or lockfile differs from its resolution'
			)
		),
		pm: pmFlag
	},
	({ filter, check, pm }) =>
		lockTemplates({
			check,
			...(Option.isSome(filter) ? { filter: filter.value } : {}),
			...(Option.isSome(pm) ? { pm: pm.value } : {})
		})
);
/**
 * `fuselage templates verify`: each template as a tenant receives it: its tracked files alone in a scratch directory,
 * installed from its frozen lock, `fuselage check`ed, formally verified (`fuselage verify`), and built once. Unfiltered,
 * only the templates changed since `origin/main`. Run in CI before publishing. Exit 0 ok, 2 on any failed step.
 */
const verifyCommand = Command.make(
	'verify',
	{
		filter: optional('filter').pipe(
			Flag.withDescription(
				'one template directory or handle; the templates changed since origin/main when absent'
			)
		),
		pm: pmFlag
	},
	({ filter, pm }) =>
		verifyTemplates(process.cwd(), Option.getOrUndefined(filter), Option.getOrUndefined(pm))
);
/**
 * `fuselage templates publish --out=<dir>`: packs each built template's release for CI to upload by digest:
 * `bundle/<b>.tar.gz`, `source/<s>.tar.gz`, `seed/<p>.tar.gz` (the `base` pack; `test` is never published) and
 * `template/<directory>/<b>.json` (its `release.json`). Run after `fuselage build`. Nothing serves a release until the host
 * is told its bundle digest; the host fetches and verifies each part, then cuts the template's demo workspaces over
 * (same schema: flip; changed: pause, migrate, flip). Customer workspaces own their source and never follow. Exit 0 ok,
 * 2 when a template has no `.norbital/release.json`.
 */
const publishCommand = Command.make(
	'publish',
	{
		out: Flag.String('out').pipe(
			Flag.withDescription('the directory the release objects are written under')
		),
		filter: optional('filter').pipe(
			Flag.withDescription('one template directory or handle; every template when absent')
		)
	},
	({ out, filter }) =>
		publishTemplates({ out, ...(Option.isSome(filter) ? { filter: filter.value } : {}) })
);
/**
 * `fuselage templates`: the template repository's CI verbs (`check`, `lock`, `verify`, `publish`), run from its
 * root. A template pinning another Fuselage release is delegated to that release's CLI.
 */
export const templatesCommand = Command.make('templates').pipe(
	Command.withSubcommands([checkCommand, lockCommand, verifyCommand, publishCommand])
);
