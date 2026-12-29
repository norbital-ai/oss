/// <reference types="node" />
// A check's kept answers: the next one gives what a fresh one would, whatever was edited, and works out only that.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from '@effect/vitest';
import * as BunServices from '@effect/platform-bun/BunServices';
import { Effect } from 'effect';
import { scratchPath } from '../../../scripts/lib/scratch.ts';
import { check } from '../src/compiler/check/index.ts';
import { keptAnswers } from '../src/compiler/check/kept.ts';

const INTL = "new Intl.NumberFormat('en').format(n)";
const PAGE = 'src/lib/Greeting.svelte',
	SERVICE = 'src/service/money/+service.ts',
	VERIFY = 'src/service/money/+verify.tla.ts',
	MODEL = 'src/data/model/notes/+model.ts';
const page = (extra = '') =>
	`<script lang="ts">\n\tlet { ctx } = $props();\n${extra}</script>\n<p>{ctx.t('hello')}</p>\n`;
const model = (field = '', label = 'title') =>
	`import { model } from '@norbital-ai/fuselage';\nimport { shown } from '../../../service/money/+service.ts';\nexport default model('notes', { description: 'Notes' + shown(1).slice(9), record_label: 'record.${label}', fields: { title: { kind: 'text' }${field} }, queries: { default: { fields: 'all' } } });\n`;
const FILES = {
	'src/+workspace.ts':
		"import { workspace } from '@norbital-ai/fuselage';\nexport default workspace({ tz: 'UTC', locale: 'en' });\n",
	'src/i18n/+messages.ts':
		"import { messages } from '@norbital-ai/fuselage';\nexport default messages({ hello: 'Hello' });\n",
	[MODEL]: model(),
	[SERVICE]: 'export const shown = (n: number) => String(n);\n',
	[VERIFY]:
		"import { shown } from './+service.ts';\nexport const state = { text: shown(1) };\nexport const invariants = { nonEmpty: () => state.text.length > 0 };\n",
	[PAGE]: page()
};

it.live(
	'answers as a fresh check does after every edit, and evaluates the declarations only when their source changed',
	() =>
		Effect.gen(function* () {
			const root = yield* Effect.acquireRelease(scratchPath(`kept-${randomUUID()}`), (dir) =>
				Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
			);
			const write = (path: string, text: string | null) => {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				if (text === null) rmSync(join(root, path));
				else writeFileSync(join(root, path), text);
			};
			for (const [path, text] of Object.entries(FILES)) write(path, text);
			mkdirSync(join(root, 'node_modules'));
			const kept = Effect.gen(function* () {
				const answers = yield* keptAnswers(root);
				const found = yield* check(root, { timing: false, kept: answers.kept });
				yield* answers.save;
				return found;
			});
			const first = yield* kept;
			expect(first.errors).toEqual([]);
			expect(first.stages).toContain('evaluate');
			expect(existsSync(join(root, '.norbital/check.json'))).toBe(true);
			/** Each edit, the codes it leads to, and whether the declarations are evaluated for it. */
			const edits: readonly (readonly [string, string | null, readonly string[], boolean])[] = [
				[
					PAGE,
					page("\tconst missing = () => ctx.t('no_such');\n"),
					['check/messages-undeclared-key'],
					false
				],
				[PAGE, page(), [], false],
				[
					'src/lib/unused.ts',
					`export const bad = (n: number) => ${INTL};\n`,
					['check/intl-per-call'],
					true
				],
				['src/lib/unused.ts', null, [], true],
				[MODEL, model(", total: { kind: 'int' }"), [], true],
				[SERVICE, "export const shown = (n: number) => 'x'.repeat(n);\n", [], true],
				[
					VERIFY,
					"import { shown } from './+service.ts';\nexport const state = { text: shown(2) };\nexport const invariants = { nonEmpty: () => state.text.length > 0 };\n",
					[],
					false
				],
				[MODEL, model('', 'nothing'), ['schema/schema', 'model/label'], true]
			];
			for (const [path, text, codes, evaluated] of edits) {
				write(path, text);
				const found = yield* kept,
					fresh = yield* check(root, { timing: false });
				expect({ path, codes: found.errors.map(({ code }) => code) }).toEqual({ path, codes });
				expect(found.errors).toEqual(fresh.errors);
				expect(found.manifest).toEqual(fresh.manifest);
				expect(found.names).toBe(fresh.names);
				expect({ path, evaluated: found.stages.includes('evaluate') }).toEqual({ path, evaluated });
			}
		}).pipe(Effect.scoped, Effect.provide(BunServices.layer))
);
