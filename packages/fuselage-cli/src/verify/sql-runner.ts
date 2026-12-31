// Shared Vitest runner for colocated platform SQL statement cases (`src/**/*.verify.sql.ts`).
import type { PGlite } from '@electric-sql/pglite';
import {
	describe as defaultDescribe,
	expect as defaultExpect,
	it as defaultIt
} from '@effect/vitest';
import { Effect, Exit, Scope } from 'effect';
import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PlatformTlaSuiteApi } from './platform-runner.ts';

/** One statement a builder of the sibling `*.sql.ts` answers for the inputs its name says. */
export interface SqlCase {
	readonly name: string;
	readonly statement: { readonly text: string; readonly params: readonly unknown[] };
}

/** Configuration for `describePlatformSqlCases`; `R` is what every cases file is given to build its statements from. */
export interface PlatformSqlCasesOptions<R> {
	/** Human-readable package label used in suite and test names. */
	readonly label: string;
	/** Calling test file's `import.meta.url` (the package root is its parent directory). */
	readonly testFileUrl: string;
	/** The database every statement is described against, its schema in place; closed with the suite. */
	readonly database: Effect.Effect<PGlite, unknown, Scope.Scope>;
	/** The fixture that schema was built from (a manifest, for one). */
	readonly reference: R;
	/** Fewest cases files expected under `src/` (default `1`). */
	readonly minFiles?: number | undefined;
	/** Optional test-runner hooks override for standalone packages outside the main workspace root. */
	readonly suite?: PlatformTlaSuiteApi | undefined;
}

const collect = (dir: string): readonly string[] =>
	readdirSync(dir, { withFileTypes: true })
		.flatMap((entry) =>
			entry.isDirectory()
				? collect(join(dir, entry.name))
				: entry.name.endsWith('.verify.sql.ts')
					? [join(dir, entry.name)]
					: []
		)
		.toSorted();

const isCases = (value: unknown): value is (reference: unknown) => readonly SqlCase[] =>
	typeof value === 'function';

/**
 * Registers a Vitest suite that asks PostgreSQL to describe every statement of every `*.verify.sql.ts` under a
 * package's `src/`: the statement is parsed and analysed against the real schema (its tables, columns, functions and types) and
 * never run, and the parameters it takes are counted against those its builder sends.
 */
export function describePlatformSqlCases<R>(options: PlatformSqlCasesOptions<R>): void {
	const packageRoot = resolve(dirname(fileURLToPath(options.testFileUrl)), '..');
	// `SQL_CASES=<part of a path>` describes only the cases files under it: one family while it is being written
	const only = process.env['SQL_CASES'];
	const files = collect(join(packageRoot, 'src')).filter(
		(file) => only === undefined || file.includes(only)
	);
	const describe = options.suite?.describe ?? defaultDescribe;
	const expect = options.suite?.expect ?? defaultExpect;
	const it = options.suite?.it ?? defaultIt;
	describe(`${options.label} SQL statements (src/**/*.verify.sql.ts)`, () => {
		// opened by the first test that needs it and closed by the suite's last: the tests of one file run in order
		const scope = Effect.runSync(Scope.make());
		let opening: Promise<PGlite> | undefined;
		const database = () => (opening ??= Effect.runPromise(Scope.provide(options.database, scope)));

		it(`discovers ${options.label} statement cases`, () => {
			expect(files.length).toBeGreaterThanOrEqual(options.minFiles ?? 1);
		});
		for (const file of files) {
			const name = relative(packageRoot, file).replaceAll('\\', '/');
			it(`describes ${name}`, async () => {
				const cases: unknown = (await import(pathToFileURL(file).href)).cases;
				expect(isCases(cases), `${name} exports no cases function`).toBe(true);
				if (!isCases(cases)) return;
				const pg = await database();
				const built = cases(options.reference);
				expect(built.length, `${name} builds no statement`).toBeGreaterThan(0);
				const refused: string[] = [];
				for (const { name: label, statement } of built) {
					const described = await pg.describeQuery(statement.text).then(
						(answer) => ({ takes: answer.queryParams.length, refusal: undefined }),
						(cause: unknown) => ({
							takes: 0,
							refusal: cause instanceof Error ? cause.message : String(cause)
						})
					);
					if (described.refusal !== undefined)
						refused.push(`${label}: ${described.refusal}\n${statement.text}`);
					else if (described.takes !== statement.params.length)
						refused.push(
							`${label}: the statement takes ${described.takes} parameters and is sent ${statement.params.length}\n${statement.text}`
						);
				}
				expect(refused, refused.join('\n\n')).toEqual([]);
			});
		}
		it(`closes the ${options.label} statement database`, () =>
			Effect.runPromise(Scope.close(scope, Exit.void)));
	});
}
