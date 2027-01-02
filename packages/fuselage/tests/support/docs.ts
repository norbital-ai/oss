// The API reference and authoring skills `scripts/docs.ts` wrote to `build/docs/`, read and decoded once for the suites
// that check them.
import { readFileSync } from 'node:fs';
import { Effect, Schema } from 'effect';
import {
	doc_file,
	DocIndexSchema,
	DocNamespaceSchema,
	DocSkillSchema,
	skill_file
} from '../../scripts/docs-corpus.ts';
import { DOCS_DIR } from '../../src/docs/index.ts';

const read = <A, I>(schema: Schema.Codec<A, I>, file: string) =>
	Effect.suspend(() =>
		Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
			readFileSync(new URL(file, DOCS_DIR), 'utf8')
		)
	);

/** `index()`, and by name `namespace(ns)`, `symbol(ns, name)` and `skill(name)`, each `null` for an unknown one. */
export const docs = Effect.runSync(
	Effect.cached(
		Effect.gen(function* () {
			const index = yield* read(DocIndexSchema, 'index.json');
			const namespaces = new Map(
				yield* Effect.forEach(index.namespaces, ({ namespace }) =>
					Effect.map(
						read(DocNamespaceSchema, doc_file(namespace)),
						(document) => [namespace, document] as const
					)
				)
			);
			const skills = new Map(
				yield* Effect.forEach(index.skills, ({ name }) =>
					Effect.map(
						read(DocSkillSchema, skill_file(name)),
						(document) => [name, document] as const
					)
				)
			);
			return {
				index: () => index,
				namespace: (namespace: string) => namespaces.get(namespace) ?? null,
				symbol: (namespace: string, name: string) =>
					namespaces.get(namespace)?.symbols.find((symbol) => symbol.name === name) ?? null,
				skill: (name: string) => skills.get(name) ?? null
			};
		})
	)
);
