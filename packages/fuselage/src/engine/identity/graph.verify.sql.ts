// Statement case of `graph.sql.ts`, described against the reference schema.
import type { EngineManifest } from '../manifest.ts';
import { teamsSql } from './graph.sql.ts';

export const cases = (_m: EngineManifest) => [{ name: 'every team', statement: teamsSql() }];
