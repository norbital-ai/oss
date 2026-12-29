/// <reference types="node" />
// What a check worked out, for the next one: each answer under a hash of what it was worked out from, in
// `.norbital/check.json`. A check that went all the way leaves only the answers it used.
import { randomUUID } from 'node:crypto';
import { Effect, FileSystem, Path, Schema } from 'effect';
import { installation } from '@norbital-ai/host-api/node';
import { sha256_hex } from '@norbital-ai/store';

export type Kept = {
	/** The answer to what was `read` before; else `work`'s, kept. */
	readonly answer: <A>(
		schema: Schema.Codec<A, unknown>,
		read: readonly string[],
		work: () => A
	) => A;
	/** An answer an Effect works out: what is held of `read`, and how to hold it. */
	readonly held: <A>(schema: Schema.Codec<A, unknown>, read: readonly string[]) => A | undefined;
	readonly hold: (read: readonly string[], answer: unknown) => void;
	/** The same answers, for work that reads `more` too. */
	readonly over: (more: string) => Kept;
};
/** Keeps nothing: a build works everything out. */
export const FRESH: Kept = {
	answer: (_schema, _read, work) => work(),
	held: () => undefined,
	hold: () => {},
	over: () => FRESH
};

const Answers = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
/** The answers the last check of `root` left, and how this one leaves its own. */
export const keptAnswers = Effect.fn('fuselage.keptAnswers')(function* (root: string) {
	const fs = yield* FileSystem.FileSystem,
		path = yield* Path.Path;
	const file = path.join(root, '.norbital', 'check.json');
	const last = (yield* fs.exists(file))
		? yield* Schema.decodeUnknownEffect(Answers)(yield* fs.readFileString(file))
		: {};
	const used = new Map<string, unknown>();
	const over = (base: string): Kept => {
		const keyOf = (read: readonly string[]) => sha256_hex(JSON.stringify([base, ...read]));
		const held = <A>(schema: Schema.Codec<A, unknown>, key: string): A | undefined => {
			const answer = used.get(key) ?? last[key];
			if (answer === undefined) return undefined;
			used.set(key, answer);
			return Schema.decodeUnknownSync(schema)(answer);
		};
		return {
			answer: (schema, read, work) => {
				const key = keyOf(read),
					before = held(schema, key);
				if (before !== undefined) return before;
				const answer = work();
				used.set(key, answer);
				return answer;
			},
			held: (schema, read) => held(schema, keyOf(read)),
			hold: (read, answer) => void used.set(keyOf(read), answer),
			over: (more) => over(sha256_hex(`${base}\n${more}`))
		};
	};
	return {
		// the checker itself is one of the workspace's packages
		kept: over(yield* installation(path.join(root, 'node_modules'))),
		save: Effect.gen(function* () {
			const next = `${file}.${randomUUID()}`;
			yield* fs.makeDirectory(path.dirname(file), { recursive: true });
			yield* fs.writeFileString(next, JSON.stringify(Object.fromEntries(used)));
			yield* fs.rename(next, file);
		})
	};
});
