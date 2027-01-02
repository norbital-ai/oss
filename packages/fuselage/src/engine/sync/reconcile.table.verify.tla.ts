// Direct-import formal verification of production `reconcile.kernel.ts`, every plan whole.
// One remote row, at each version it may come with and as deleted or not, meets each thing the id map may say of it and a
// stored record with its key or none. Its record, what is written and what the map keeps are each held against the rule,
// so an entry that should go and one that should stay are told apart.
import { outdated, reconcileRow } from './reconcile.kernel.ts';

type Version = 'none' | '9' | '10' | '11';
/** What the id map says: nothing, a record that stands, or one that was removed here. */
type Known = 'unknown' | 'stands' | 'removed';

let known: Known = 'unknown';
/** The version the map holds, where it knows the row. */
let held: 'none' | '10' = 'none';
/** Whether a stored record no map names has the row's key. */
let own = false;

export function theMapSays(next: Known, version: 'none' | '10') {
	known = next;
	held = next === 'unknown' ? 'none' : version;
}
export function aRecordHasItsKey(has: boolean) {
	own = has;
}

const versionOf = (version: Version): string | null => (version === 'none' ? null : version);
const plan = (version: Version, deleted: boolean) =>
	reconcileRow(
		{ version: versionOf(version), deleted },
		known === 'unknown'
			? undefined
			: { record: 'mapped', version: versionOf(held), live: known === 'stands' },
		own ? 'own' : undefined,
		() => 'minted'
	);
const VERSIONS: readonly Version[] = ['none', '9', '10', '11'];
const every = (holds: (version: Version, deleted: boolean) => boolean): boolean =>
	VERSIONS.every((version) => holds(version, false) && holds(version, true));
const seenAlready = (version: Version): boolean =>
	held === '10' && (version === '9' || version === '10');

/** The mapped one while it stands, else the stored one with its key, else the one it was, else a new one. */
export function aRowHasOneRecord() {
	const due =
		known === 'stands' ? 'mapped' : own ? 'own' : known === 'removed' ? 'mapped' : 'minted';
	return every((version, deleted) => plan(version, deleted).id === due);
}

export function onlyANewerRowIsWritten() {
	const stands = known === 'stands' || own;
	return every((version, deleted) => {
		const due = seenAlready(version) ? 'none' : !deleted ? 'upsert' : stands ? 'delete' : 'none';
		return plan(version, deleted).act === due;
	});
}

/** The newest version is kept, a deletion's too. */
export function theMapKeepsTheNewestVersion() {
	return every((version, deleted) => {
		const newest = seenAlready(version) || version === 'none' ? held : version;
		if (newest === 'none') return true;
		const { map } = plan(version, deleted);
		return map.kind === 'mark' && map.version === newest;
	});
}

/** With no version to remember, a row that came is mapped and one that is gone is forgotten. */
export function aDeletionWithoutAVersionIsForgotten() {
	if (held !== 'none') return true;
	const came = plan('none', false).map;
	const gone = plan('none', true).map;
	return (
		came.kind === 'mark' &&
		came.version === null &&
		gone.kind === (known === 'unknown' && !own ? 'leave' : 'release')
	);
}

/** Only a version that is known to be no newer than the one held is outdated. */
export function aVersionIsOutdatedByTheOneHeld() {
	const against = versionOf(held);
	return (
		VERSIONS.every((version) => outdated(versionOf(version), against) === seenAlready(version)) &&
		!outdated(null, null) &&
		!outdated('Fri, 01 Jan 2027 00:00:00 GMT', 'Sat, 02 Jan 2027 00:00:00 GMT') &&
		outdated('"a1"', '"a1"')
	);
}
