// The rate windows' statements (`limits.ts`), each built whole from its inputs and described against the schema by
// `limits.verify.sql.ts`.
import type { Sql } from '@norbital-ai/host-api';
import { Chain } from '../write/sql.ts';
import { chargedPiece, OPEN_WINDOWS_SQL, type Charged } from './rate.ts';

/** The tenant's open windows. */
export const openWindowsSql = (): Sql => ({ text: OPEN_WINDOWS_SQL, params: [] });
/** Charges whose work writes nothing of its own. */
export const saveChargesSql = (charged: Charged): Sql => {
	const chain = new Chain();
	chargedPiece(chain, charged);
	return chain.sql('true');
};
