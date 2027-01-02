// What the gate makes of a spec the checker takes without a word, or with a line beside "No error has been found": a
// function it never calls, one whose answer it drops, an action that throws. Each spec goes through the real checker, so
// one that words this another way fails here first.
import { join } from 'node:path';
import * as BunServices from '@effect/platform-bun/BunServices';
import { expect, it } from '@effect/vitest';
import { Effect, FileSystem } from 'effect';
import { DEFAULT_BOUNDS, makeTlaTsBackend } from '../src/verify/backend.ts';

/** What the gate says of a sound spec of three states with `more` in it, beside a module and a package of types. */
const verified = Effect.fnUntraced(
	function* (more: string) {
		const fs = yield* FileSystem.FileSystem,
			dir = yield* fs.makeTempDirectoryScoped({ prefix: 'fuselage-spec-gate-' }),
			spec = join(dir, 'demo.verify.tla.ts');
		yield* fs.writeFileString(
			join(dir, 'types.ts'),
			'export type Kept = { readonly sound: boolean };\n'
		);
		const kinds = join(dir, 'node_modules', 'kinds');
		yield* fs.makeDirectory(kinds, { recursive: true });
		yield* fs.writeFileString(
			join(kinds, 'package.json'),
			'{ "name": "kinds", "types": "index.d.ts" }'
		);
		yield* fs.writeFileString(
			join(kinds, 'index.d.ts'),
			"export type Kind = 'one' | 'two'; export type Kept = { readonly sound: boolean };"
		);
		yield* fs.writeFileString(
			spec,
			`let n = 0;
let seen = 0;
export const step = (): void => {
	n = (n + 1) % 3;
};
export const small = (): boolean => n < 3 && seen < 3;
${more}`
		);
		return yield* makeTlaTsBackend(dir).checkSpec(spec, DEFAULT_BOUNDS);
	},
	Effect.scoped,
	Effect.provide(BunServices.layer)
);

it.live('a spec passes where each action runs and each invariant is held true', () =>
	Effect.gen(function* () {
		// `Init` and `$x` are no names TLA+ leaves free: the checker writes them another way
		const outcome = yield* verified(`export const choose = (to: 1 | 2): void => {
	if (n > 0) seen = to;
};
export const Init = (): boolean => n >= 0;
export const $x = (): boolean => seen >= 0;
`);
		expect(outcome).toMatchObject({ kind: 'passed', distinctStates: 9 });
	})
);

it.live('a spec that reads `pure` is checked with the types of the modules beside it', () =>
	Effect.gen(function* () {
		const outcome = yield* verified(`import '@norbital-ai/fuselage/pure';
import type { Kept } from './types.ts';
const KEPT: Kept = { sound: true };
export const sound = () => n < 3 && KEPT.sound;
`);
		expect(outcome).toMatchObject({ kind: 'passed', distinctStates: 3 });
	})
);

it.live('a spec whose values a package lists is checked with each of them', () =>
	Effect.gen(function* () {
		const outcome = yield* verified(`import type { Kept, Kind } from 'kinds';
const KEPT: Kept = { sound: true };
export const choose = (kind: Kind): void => {
	seen = kind === 'one' ? 1 : 2;
};
export const sound = () => n < 3 && KEPT.sound;
`);
		expect(outcome).toMatchObject({ kind: 'passed', distinctStates: 9 });
	})
);

it.live(
	'a spec fails for each function the checker never calls, and each whose answer it drops',
	() =>
		Effect.gen(function* () {
			const outcome = yield* verified(`export const held = (open: boolean | 'none'): void => {
	seen = open === 'none' ? 9 : 1;
};
export const counted = (many: 1 | 'many'): void => {
	seen = many === 'many' ? 9 : 1;
};
export const refused = (): void => {
	throw new Error('never');
};
export const maybe = (): boolean | undefined => (n === 2 ? undefined : true);
export const quiet = () => {
	if (n === 1) return;
	return n < 9;
};
export const at = (most: 1 | 2): boolean => n < most;
`);
			expect(outcome).toMatchObject({
				kind: 'error',
				error: [
					"'held' is never called: its parameter open is a union of string and boolean, whose values TLC can't compare",
					"'counted' is never called: its parameter many is a union of string and number, whose values TLC can't compare",
					"'refused' is never called: every call of it throws",
					"'maybe' is called, but nothing reads its answer: an invariant takes no parameter and returns only a boolean",
					"'quiet' is called, but nothing reads its answer: an invariant takes no parameter and returns only a boolean",
					"'at' is called, but nothing reads its answer: an invariant takes no parameter and returns only a boolean"
				].join('\n')
			});
		})
);

it.live('a spec fails where an action throws, which is no refusal', () =>
	Effect.gen(function* () {
		const outcome = yield* verified(`export const choose = (to: 1 | 2): void => {
	if (to === 2) throw new Error('no room');
	seen = to;
};
`);
		expect(outcome.kind).toBe('error');
		expect(outcome.kind === 'error' ? outcome.error : '').toMatch(
			/choose throws: no room \(arguments <<2>>, at .*demo\.verify\.tla\.ts:7\)/
		);
	})
);
