// Pure zero-dependency row reconciliation kernel (`read.ts` and `reconcile.verify.tla.ts`): what one remote row does to
// the record it maps, whatever order its versions arrive in.
import { remoteVersionNewer } from './version.kernel.ts';

/** Whether a remote version brings nothing new over the one held. A row or a map entry without one is never outdated. */
export const outdated = (version: string | null, held: string | null): boolean =>
	version !== null && held !== null && !remoteVersionNewer(version, held);

/** The id map's entry for a remote row; `live`: its record still stands here. */
export type KnownRow = {
	readonly record: string;
	readonly version: string | null;
	readonly live: boolean;
};
export type RowPlan = {
	readonly id: string;
	readonly act: 'upsert' | 'delete' | 'none';
	/** What the id map keeps: the row at a version, nothing any more, or what it had. */
	readonly map:
		| { readonly kind: 'mark'; readonly version: string | null }
		| { readonly kind: 'release' }
		| { readonly kind: 'leave' };
};
/**
 * What one remote row does. Its record is the one the id map names, else a stored one with its key (`adopted`), else one
 * minted for it. An outdated row writes nothing and keeps the version held. A deleted one with a version leaves it
 * behind, so a later, older row cannot bring the record back.
 */
export const reconcileRow = (
	row: { readonly version: string | null; readonly deleted: boolean },
	known: KnownRow | undefined,
	adopted: string | undefined,
	mint: () => string
): RowPlan => {
	const record = known?.live === true ? known.record : adopted;
	const id = record ?? known?.record ?? mint();
	const held = known?.version ?? null;
	if (outdated(row.version, held)) return { id, act: 'none', map: { kind: 'mark', version: held } };
	const version = row.version ?? held;
	if (!row.deleted) return { id, act: 'upsert', map: { kind: 'mark', version } };
	return {
		id,
		act: record === undefined ? 'none' : 'delete',
		map:
			version !== null
				? { kind: 'mark', version }
				: known === undefined && record === undefined
					? { kind: 'leave' }
					: { kind: 'release' }
	};
};
