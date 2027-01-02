/// <reference types="node" />
// `@norbital-ai/fuselage/docs`: where this package keeps its API reference and authoring skills as data. `scripts/docs.ts`
// writes them at build time from every public entry's declarations and `oss/skills/` (one JSON document per namespace and
// per skill, plus `index.json`); the website renders them.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * This build's `build/docs/`: what a host serves as a release's `../docs/<file>` (`artifact_port`'s `docs`).
 *
 * `src/docs` and `build/docs` are both two levels under the package root, so this resolves from either. A path, not
 * `new URL(…, import.meta.url)`, which Vite rewrites to a served asset URL outside Node environments.
 */
export const DOCS_DIR = pathToFileURL(join(import.meta.dirname, '../../build/docs/'));
