// Direct-import formal verification of production `reconcile.kernel.ts`.
// One remote row is delivered in any order, any number of times, with versions, without one, or as deleted, while its
// user removes the record or makes one with the same key.
// Proves, over every interleaving:
// 1. An older or repeated version writes nothing: what a record shows never goes back, and a record removed here or
//    there never comes back for a version already seen.
// 2. The id map's version only rises, a deletion's included.
// 3. The same delivery again plans nothing new.
// 4. The row has one record: the one mapped while it stands, else the stored one with its key, else a minted one.
import { outdated, reconcileRow, type RowPlan } from './reconcile.kernel.ts';

type Version = '9' | '10' | '11' | 'none';
type Held = { readonly id: 'own' | 'minted'; readonly shows: 'user' | Version };

const RANK: Readonly<Record<Version, number>> = { none: 0, '9': 1, '10': 2, '11': 3 };

let record: Held | null = null;
let mark: { readonly record: string; readonly version: string | null } | null = null;
/** The newest version delivered so far. */
let top: Version = 'none';
let wentBack = false;
let replayed = false;
let doubled = false;

const versionOf = (version: Version): string | null => (version === 'none' ? null : version);
const plan = (version: Version, deleted: boolean): RowPlan => {
	const live = mark !== null && record?.id === mark.record;
	return reconcileRow(
		{ version: versionOf(version), deleted },
		mark === null ? undefined : { ...mark, live },
		live ? undefined : record?.id,
		() => 'minted'
	);
};
const apply = ({ id, act, map }: RowPlan, version: Version) => {
	if (act === 'delete') record = null;
	if (act === 'upsert') record = { id: id === 'own' ? 'own' : 'minted', shows: version };
	if (map.kind === 'mark') mark = { record: id, version: map.version };
	if (map.kind === 'release') mark = null;
};

export function rowArrives(version: Version, deleted: boolean) {
	const seen = version !== 'none' && RANK[version] <= RANK[top];
	if (outdated(versionOf(version), versionOf(top)) !== seen) wentBack = true;
	const planned = plan(version, deleted);
	if (seen && planned.act !== 'none') wentBack = true;
	if (!seen && !deleted && planned.act !== 'upsert') wentBack = true;
	if (!seen && deleted && planned.act !== (record === null ? 'none' : 'delete')) wentBack = true;
	if (record !== null && planned.id !== record.id) doubled = true;
	apply(planned, version);
	if (RANK[version] > RANK[top]) top = version;

	const [heldRecord, heldMark] = [record, mark];
	const again = plan(version, deleted);
	if ((version !== 'none' || deleted) && again.act !== 'none') replayed = true;
	apply(again, version);
	if (record?.id !== heldRecord?.id || record?.shows !== heldRecord?.shows) replayed = true;
	if (mark?.record !== heldMark?.record || mark?.version !== heldMark?.version) replayed = true;
}

export function userRemoves() {
	record = null;
}

/** A record of the row's key is made here: mapped by nothing, or in the place of the one that was. */
export function userMakes() {
	if (record === null) record = { id: 'own', shows: 'user' };
}

export function neverGoesBack() {
	return !wentBack;
}

/** Whatever order the versions came in, the map holds the newest; a record that shows one shows that one. */
export function theMapHoldsTheNewest() {
	return (
		(mark === null ? top === 'none' : (mark.version ?? 'none') === top) &&
		(record === null || RANK[record.shows === 'user' ? 'none' : record.shows] <= RANK[top]) &&
		(record === null || record.shows === 'user' || record.shows === 'none' || record.shows === top)
	);
}

export function theSameDeliveryAgainChangesNothing() {
	return !replayed;
}

export function oneRecordForARow() {
	return !doubled;
}
