#!/usr/bin/env node
/// <reference types="node" />
import { Console, Deferred, Effect, Exit, Option, Predicate, Schema } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import * as BunRuntime from '@effect/platform-bun/BunRuntime';
import * as BunServices from '@effect/platform-bun/BunServices';
import { readFileSync, realpathSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CheckDiagnostic } from '@norbital-ai/host-api';
import { diagnose } from './check.ts';
import { dev, tethered } from './dev.ts';
import { host_file_of } from '@norbital-ai/host-api/node';
import { platformCommand } from './platform.ts';
import { templatesCommand } from './templates.ts';
import {
	AuthorErrors,
	authorErrors,
	buildWorkspace,
	generateMigrations,
	ToolFailure,
	watchWorkspace,
	type Built,
	type Log
} from './build.ts';
import { verifyWorkspace } from './verify.ts';
import { operationsEndpoint, seedWorkspace, type SeedTarget } from './seed.ts';
import { resolveBuildToolchain } from './toolchain.kernel.ts';

const print = (errors: readonly CheckDiagnostic[]) =>
	Effect.forEach(errors, (error) =>
		Console.error(
			`${error.code} ${error.message}${error.help === undefined ? '' : `\n${error.help}`}`
		)
	).pipe(Effect.andThen(Console.error(`${errors.length} errors`)));
/** A failure's words and those of each cause under it (a build's Vite error rides `cause`), never a blank line. */
const reason = (error: unknown): string => {
	const words: string[] = [];
	for (let at = error, depth = 0; at !== undefined && at !== null && depth < 8; depth++) {
		const message = Predicate.hasProperty(at, 'message') ? String(at.message) : String(at);
		if (message !== '' && !words.includes(message)) words.push(message);
		at = Predicate.hasProperty(at, 'cause') ? at.cause : undefined;
	}
	return words.length === 0 ? String(error) : words.join('\n  caused by: ');
};
/** An author's failure: its diagnostics, or with none its message, never a bare count. */
const failed = (error: AuthorErrors) =>
	error.errors.length === 0 ? Console.error(reason(error)) : print(error.errors);
const dir = Argument.String('dir').pipe(
	Argument.withDescription('the workspace directory (default: the current one)'),
	Argument.withDefault('.')
);
const log: Log = (line) => console.log(line);
const json = Flag.Boolean('json').pipe(
	Flag.withDescription('a job: the errors also as one JSON line on stderr'),
	Flag.withDefault(false)
);
const noTsTypes = Flag.Boolean('no-ts-types').pipe(
	Flag.withDescription(
		'leave out the type errors, which a host asks of its own type service, and leave it the names index in .norbital/names.ts'
	),
	Flag.withDefault(false)
);
/** A job reads a failed run's errors from the last stderr line, `{"errors":[…]}`. */
const reported = (json: boolean) => (error: AuthorErrors) =>
	json
		? failed(error).pipe(
				Effect.andThen(Console.error(JSON.stringify({ errors: error.errors }))),
				Effect.andThen(Effect.fail(error))
			)
		: Effect.fail(error);
/**
 * `fuselage check`: every author error of every stage in one run, then one type check over the workspace's own
 * `node_modules`: discover → bundle → evaluate → manifest → names → seed decode → schema and migration history → types. Run it before a commit and in CI. Exit 0 ok, 1 author errors, 2 tool failure.
 */
const checkCommand = Command.make('check', { dir, json, noTsTypes }, ({ dir, json, noTsTypes }) =>
	Effect.gen(function* () {
		const result = yield* diagnose(resolve(dir), { tsTypes: !noTsTypes });
		if (result.errors.length > 0) return yield* Effect.fail(authorErrors(result.errors));
		for (const advice of result.advice) yield* Console.log(`note ${advice.code} ${advice.message}`);
		yield* Console.log(`ok (${result.stages.join(' → ')}${noTsTypes ? '' : ' → types'})`);
	}).pipe(Effect.catchTag('AuthorErrors', reported(json)))
);
/**
 * `fuselage dev` tethered, the realm's per-template process (`env start`): a first build, then one per settled edit, each
 * handed to the page dev server (`tethered`); a failure never ends it.
 */
const watching = (dir: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const root = resolve(dir);
			const options = { log, spaServed: true };
			const serve = yield* tethered(root, log);
			const first = yield* buildWorkspace(root, options).pipe(
				Effect.map((first): Built | undefined => first),
				Effect.catchTag('AuthorErrors', (error) => failed(error).pipe(Effect.as(undefined)))
			);
			if (first !== undefined) yield* serve(first);
			yield* watchWorkspace(root, options, serve, first).pipe(
				// the realm's overlay replaced this workspace's packages: close scopes and let BunRuntime exit cleanly
				Effect.raceFirst(overlaid(root))
			);
		})
	);
/**
 * `fuselage build`: the release, built once in the template's CI and run unchanged in every environment.
 *
 * Writes `.norbital/bundle/` (manifest, guest, client and server pages, assets, migrations and the `physical.json`
 * derived from them: what a host runs),
 * `.norbital/source/` (the authored tree, which Studio uses to verify customer changes), `.norbital/seed/<pack>/`
 * (`base` from `seed/public/`, which a release carries) and, last,
 * `.norbital/release.json` naming each part's SHA-256 digest (over its file tree, `*.map` excluded), so a reader that
 * finds it finds every part. Identical source gives an identical bundle digest. An unchanged seed input reuses its
 * packs; unchanged public page graphs reuse `.norbital/cache/pages`. No type check (`fuselage check` owns it).
 *
 * Schema: when the declared schema changed it generates the next editable SQL migration under `migrations/`, then
 * replays the history on a fresh database and compares the physical schema with the declaration. Commit the SQL,
 * `snapshot.json` and `migrations.lock.json` together. A destructive step needs its acceptance line; a
 * build that would generate an unaccepted one writes nothing (`FUSELAGE_ACCEPT_DESTRUCTIVE=1` generates it accepted). Hand
 * edits to generated SQL are kept as long as replay still equals the declaration; a `-- check: <name>` line followed
 * by one `SELECT` is a post-condition that fails the file (SQLSTATE `BM005`) when it returns a row. Each file runs in
 * one transaction under the host's lock (5 s) and statement (15 s) timeouts; `CONCURRENTLY` is refused, and a backfill
 * past that budget must be reshaped.
 *
 * `--squash=<name>` replaces every migration the lock holds, data steps included, with one baseline of its snapshot's
 * schema under `migrations/squashes/`, once both leave a fresh database with the same definitions and the replaced files
 * leave no rows. Their SQL is deleted; the lock keeps every file's name and checksum, so a database that ran them all is
 * accepted as it is, and one still missing any is refused, naming the file: release them to every database first. A
 * migration this build generates follows the baseline as its own file.
 *
 * Exit 0 ok, 1 author errors, 2 tool failure.
 */
const buildCommand = Command.make(
	'build',
	{
		dir,
		json,
		squash: Flag.String('squash').pipe(
			Flag.optional,
			Flag.withDescription(
				'replace every migration with one verified baseline (name: lowercase letters, digits, _), once every database has run them all: their SQL is deleted and the lock keeps their checksums; commit migrations/ whole'
			)
		),
		platform: Flag.String('platform').pipe(
			Flag.optional,
			Flag.withDescription(
				'a directory `fuselage platform` wrote: its layer is read, and its files are left for the host to add to the bundle'
			)
		),
		migrations: Flag.Boolean('migrations').pipe(
			Flag.withDefault(false),
			Flag.withDescription('compile only: write the next migration and prove the history')
		),
		bundler: Flag.Literals('bundler', ['vite', 'bun']).pipe(
			Flag.withDefault('vite'),
			Flag.withDescription(
				'guest module bundler: vite (default, runtime-agnostic) or bun (Bun 1.5+)'
			)
		),
		aot: Flag.Boolean('aot').pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				'emit opt-in native .norbital/guest.aot via bun compile (Bun 1.5+ only; leaves .norbital/bundle/ unchanged)'
			)
		)
	},
	({ dir, json, squash, platform, migrations, bundler, aot }) =>
		Effect.gen(function* () {
			const decision = resolveBuildToolchain({
				bundler,
				aot,
				isBun: 'Bun' in globalThis
			});
			if (!decision.ok) return yield* Effect.fail(new ToolFailure({ message: decision.message }));
			yield* (
				migrations
					? generateMigrations(resolve(dir), { bundler: decision.bundler })
					: buildWorkspace(resolve(dir), {
							...(Option.isNone(squash) ? {} : { squash: squash.value }),
							...(Option.isNone(platform) ? {} : { platform: platform.value }),
							bundler: decision.bundler,
							aot: decision.emitAot,
							log
						})
			).pipe(Effect.catchTag('AuthorErrors', reported(json)));
		})
);
/** Settles once `env link` writes `.norbital/overlay.stamp`: the installed first-party packages changed. */
const overlaid = (root: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const done = yield* Deferred.make<void>();
			yield* Effect.acquireRelease(
				Effect.sync(() =>
					watch(join(root, '.norbital'), (_event, file) => {
						if (file === 'overlay.stamp') Deferred.doneUnsafe(done, Exit.void);
					})
				),
				(watcher) => Effect.sync(() => watcher.close())
			);
			return yield* Deferred.await(done);
		})
	);
/**
 * `fuselage dev`: the workspace's `norbital.host.ts` (or `--host=<file>`) serves it untethered with that file's Facilities,
 * pages hot reloaded from source. Neither, or `--tethered` (which ignores any host file): tethered, it builds on save,
 * serves its pages from source for local Colony to proxy, and Colony serves the rest of each build.
 *
 * Tethered: one build, then one per burst of edits under `src/`, `seed/` and `migrations/*.sql` (150 ms debounce); a
 * failed rebuild prints its errors and the loop goes on. No type check. Internal-SPA pages are served by a Vite dev
 * server under `/__fuselage/dev/<directory>/`, recorded in `.norbital/dev.json` (`origin`, `base`, `artifact`) after each
 * good build; a host serving that `artifact` routes the base there. A page-only `.svelte` edit hot-updates and keeps
 * the artifact hash; any other edit is a new artifact the host cuts over to, reloading open pages.
 *
 * Untethered: the host file default-exports a `Facilities` record; guest code runs on host-api's `node_guests`. Each build
 * is migrated on its `database` and activated through the needs check, so a bundle needing a member left `off`
 * refuses to start, naming it. Served at `http://127.0.0.1:<port>`; the optional `serving` export adds integration
 * links, a converter, geocoder and web reader.
 *
 * Runs until stopped; exit 2 on a tool failure.
 */
const devCommand = Command.make(
	'dev',
	{
		dir,
		port: Flag.Int('port').pipe(
			Flag.withDescription('the untethered dev server’s port on 127.0.0.1'),
			Flag.withDefault(5180)
		),
		host: Flag.String('host').pipe(
			Flag.optional,
			Flag.withDescription(
				'serve untethered with this host file (default: the workspace’s norbital.host.ts)'
			)
		),
		tethered: Flag.Boolean('tethered').pipe(
			Flag.withDefault(false),
			Flag.withDescription('build for local Colony, ignoring any norbital.host.ts')
		)
	},
	(options) =>
		Effect.gen(function* () {
			const root = resolve(options.dir);
			if (options.tethered) {
				if (Option.isSome(options.host))
					return yield* Effect.fail(
						new ToolFailure({ message: 'fuselage dev: --tethered and --host exclude each other' })
					);
				return yield* watching(options.dir);
			}
			const hostFile = yield* host_file_of(root, Option.getOrUndefined(options.host));
			if (Option.isNone(hostFile)) return yield* watching(options.dir);
			yield* Effect.scoped(
				dev(root, hostFile.value, {
					port: options.port,
					log
				}).pipe(Effect.andThen(Effect.never))
			);
		})
);
/**
 * `fuselage verify [dir]`: formal verification of a workspace's compiled manifest laws (state reachability, policy
 * liveness, unguarded write-trigger cycle detection) and every colocated `src/service/<domain>/+verify.tla.ts` /
 * `+*.verify.tla.ts` specification under strict finite-domain lint and state/depth/time bounds. Prints structured counterexample traces on invariant violation and
 * optionally emits Mermaid `stateDiagram-v2` graphs (`--mermaid`) or machine-readable JSON (`--json`).
 * Exit 0 ok, 1 verification or author errors, 2 tool failure.
 *
 * @example fuselage verify .
 * @example fuselage verify . --json --max-states=50000 --timeout-ms=5000
 */
const verifyCommand = Command.make(
	'verify',
	{
		dir,
		json,
		mermaid: Flag.Boolean('mermaid').pipe(
			Flag.withDescription('print Mermaid stateDiagram-v2 graphs for every stateful model'),
			Flag.withDefault(false)
		),
		spec: Flag.String('spec').pipe(
			Flag.optional,
			Flag.withDescription('filter colocated src/service/**/+verify.tla.ts specs by substring')
		),
		maxStates: Flag.Int('max-states').pipe(
			Flag.withDescription('maximum distinct states per spec before failing bounded verification'),
			Flag.withDefault(50_000)
		),
		maxDepth: Flag.Int('max-depth').pipe(
			Flag.withDescription('maximum BFS depth per spec'),
			Flag.withDefault(30)
		),
		timeoutMs: Flag.Int('timeout-ms').pipe(
			Flag.withDescription('maximum wall-clock milliseconds per spec'),
			Flag.withDefault(5_000)
		)
	},
	({ dir, json, mermaid, spec, maxStates, maxDepth, timeoutMs }) =>
		Effect.gen(function* () {
			const report = yield* verifyWorkspace(resolve(dir), {
				specFilter: Option.getOrUndefined(spec),
				bounds: { maxStates, maxDepth, timeoutMs }
			});
			if (json) {
				yield* Console.log(JSON.stringify(report));
			} else {
				if (report.manifest !== undefined) {
					const passed = report.manifest.laws.filter((l) => l.ok).length;
					yield* Console.log(`manifest: ${passed}/${report.manifest.laws.length} laws passed`);
					if (mermaid) {
						for (const [key, diagram] of Object.entries(report.manifest.mermaid)) {
							yield* Console.log(`\n\`\`\`mermaid\n%% ${key}\n${diagram}\n\`\`\``);
						}
					}
				}
				for (const outcome of report.specs) {
					yield* Console.log(
						`${outcome.ok ? 'ok' : 'FAIL'} ${outcome.spec} (${outcome.distinctStates} distinct / ${outcome.statesGenerated} generated states, depth ${outcome.depth}, ${outcome.durationMs}ms)`
					);
				}
				for (const warning of report.warnings) {
					yield* Console.log(`note ${warning.code} ${warning.message}`);
				}
			}
			if (!report.ok) {
				return yield* Effect.fail(authorErrors(report.errors));
			}
			if (!json) {
				yield* Console.log(
					`verified (${report.manifest?.laws.length ?? 0} manifest laws, ${report.specs.length} specs, ${report.durationMs}ms)`
				);
			}
		}).pipe(Effect.catchTag('AuthorErrors', reported(json)))
);
/**
 * `fuselage seed --bank=<checkout>`: the seeder's bank tree read and decoded in memory; with `--target=<operations url>` and
 * `--tenant=<handle>`, loaded into that demo environment, signed with `NORBITAL_OPS_SECRET` for `NORBITAL_OPS_SCOPE`
 * (default `local`).
 *
 * Decodes the public rows joined with the private ones, checks `start` names automations and every named asset
 * exists, then restores them into a scratch database before sending anything, so a seed the host would refuse fails
 * here and leaves the environment as it was. The target resets the environment to public ∪ private rows: assets and
 * the rows (in packs) go to its object store by digest, never its disk. A host's reset runs it for every template
 * whose seeder names a bank tree. Exit 0 ok, 1 author errors, 2 tool failure.
 */
const seedCommand = Command.make(
	'seed',
	{
		dir,
		json,
		bank: Flag.String('bank').pipe(
			Flag.withDescription('the bank checkout holding the seeder’s tree')
		),
		tree: Flag.String('tree').pipe(
			Flag.optional,
			Flag.withDescription('override the bank tree directory name (e.g. trade-operations-test)')
		),
		target: Flag.String('target').pipe(
			Flag.optional,
			Flag.withDescription('the full host operations URL, or an origin with NORBITAL_OPS_PATH')
		),
		tenant: Flag.String('tenant').pipe(
			Flag.optional,
			Flag.withDescription('the demo workspace handle')
		),
		skipRehearse: Flag.Boolean('skip-rehearse').pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				'when targeting a host, skip the local in-memory PGlite rehearsal and let the host validate transactionally on its candidate branch'
			)
		)
	},
	({ dir, json, bank, tree, target, tenant, skipRehearse }) =>
		Effect.gen(function* () {
			let seedTarget: SeedTarget | undefined;
			if (Option.isSome(target) || Option.isSome(tenant)) {
				if (Option.isNone(target) || Option.isNone(tenant))
					return yield* new ToolFailure({
						message: 'fuselage seed: --target and --tenant go together'
					});
				const secret = process.env['NORBITAL_OPS_SECRET'];
				if (secret === undefined || secret === '')
					return yield* new ToolFailure({ message: 'fuselage seed: NORBITAL_OPS_SECRET is unset' });
				seedTarget = {
					url: yield* operationsEndpoint(target.value, process.env['NORBITAL_OPS_PATH']),
					tenant: tenant.value,
					secret,
					scope: process.env['NORBITAL_OPS_SCOPE'] ?? 'local'
				};
			}
			yield* seedWorkspace(
				resolve(dir),
				resolve(bank),
				seedTarget,
				log,
				Option.getOrUndefined(tree),
				{ rehearse: !skipRehearse }
			).pipe(Effect.catchTag('AuthorErrors', reported(json)));
		})
);
/**
 * `fuselage`: the workspace CLI, the workspace's own pinned `@norbital-ai/fuselage-cli` (a devDependency at its Fuselage's
 * release that never enters a release). Every verb runs in the workspace or takes its directory first; `templates`
 * runs from a template repository root. Exit codes: 0 ok, 1 author error, 2 tool failure.
 */
const fuselageCommand = Command.make('fuselage').pipe(
	Command.withSubcommands([
		devCommand,
		checkCommand,
		verifyCommand,
		buildCommand,
		platformCommand,
		seedCommand,
		templatesCommand
	])
);
export const main = (argv: readonly string[]) =>
	Command.runWith(fuselageCommand, {
		// this package's own version: src/cli and build/cli both sit two levels under its root
		version: Schema.decodeUnknownSync(
			Schema.fromJsonString(Schema.Struct({ version: Schema.String }))
		)(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
	})(argv).pipe(
		Effect.as(0),
		Effect.catchTag('AuthorErrors', (error) => failed(error).pipe(Effect.as(1))),
		// its words: a host reads this line as the failure's reason
		Effect.catch((error) => Console.error(reason(error)).pipe(Effect.as(2)))
	);
if (
	process.argv[1] !== undefined &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
)
	BunRuntime.runMain(
		main(process.argv.slice(2)).pipe(
			Effect.tap((code) =>
				Effect.sync(() => {
					process.exitCode = code;
				})
			),
			Effect.provide(BunServices.layer)
		)
	);
