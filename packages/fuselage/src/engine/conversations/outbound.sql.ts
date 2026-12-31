// The statement that finds the instance a message goes to (`outbound.ts`), built whole from its inputs and described
// against the schema by `outbound.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { sql } from '../db/sql.ts';

/** The definition and owner of the instance a message is sent on. */
export const sendingInstanceSql = (instance: string): Sql =>
	sql('SELECT integration,owner FROM sys_integration WHERE id=$1', instance);
