// The team graph's statement (`graph.ts`), described against the schema by `graph.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';

/** Every team. */
export const teamsSql = (): Sql =>
	sql('SELECT id, name, parent, policies, revision FROM sys_team ORDER BY id');
