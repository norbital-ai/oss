/// <reference types="node" />
// `@norbital-ai/fuselage/docs`: the API reference and authoring skills as data. `scripts/docs.ts` writes
// it at build time from every public entry's declarations and `oss/skills/` (one JSON document per
// namespace and per skill, plus `index.json`); the website renders it and
// the agent's `docs` tool searches it (through its host's `Docs` port). Read lazily from `build/docs/`, next to this
// module in the published package.
import { readFileSync } from 'node:fs';
import { Effect, Schema } from 'effect';
import { FacilityFailure } from '@norbital-ai/host-api';
import { corpus } from '../engine/docs-corpus.ts';
import { DOCS_DIR } from '../node/docs.ts';

/** This build's `build/docs/`: what a host serves as a release's `../docs/<file>` (`artifact_port`'s `docs`). */
export { DOCS_DIR };
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
/**
 * The docs corpus, read on first run and kept: `index()`, `namespace(ns)`, `symbol(ns, name)`, `search(text)` and
 * `skill(name)`.
 * @example
 * (yield* docs).symbol('fuselage', 'model')?.signature
 */
export const docs = Effect.runSync(
	Effect.cached(
		corpus((file) =>
			Effect.try({
				try: () => readFileSync(new URL(file, DOCS_DIR), 'utf8'),
				catch: (error) =>
					new FacilityFailure({ kind: 'invalid', message: `docs ${file}: ${String(error)}` })
			}).pipe(
				Effect.flatMap((text) =>
					decodeJson(text).pipe(
						Effect.mapError(
							(error) =>
								new FacilityFailure({ kind: 'invalid', message: `docs ${file}: ${String(error)}` })
						)
					)
				)
			)
		)
	)
);
