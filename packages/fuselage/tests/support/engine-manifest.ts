import { Result } from 'effect';
import {
	decode_projected_manifest,
	project_manifest,
	type EngineManifest,
	type LoadedManifest
} from '../../src/engine/manifest.ts';

/** A fixture's loaded manifest, decoded; a refusal throws `ManifestInvalid`. */
export const engine_manifest = (m: LoadedManifest): EngineManifest =>
	Result.getOrThrow(decode_projected_manifest(project_manifest(m)));
