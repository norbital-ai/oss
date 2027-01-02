// Direct-import formal verification of production `version.kernel.ts`, pair by pair.
// Two versions a source may give are put to the kernel both ways round, beside which of them is the newer: numbers that
// differ in sign, length, whole part or fraction, two spellings of one number or one instant, and the tokens that have no
// order at all, of which any other than the one held counts as newer.
import { remoteVersionNewer } from './version.kernel.ts';

type Order =
	| 'whole numbers'
	| 'fractions'
	| 'negative numbers'
	| 'one number spelled twice'
	| 'instants'
	| 'one instant spelled twice'
	| 'tokens without an order'
	| 'a token beside a number or an instant';
type Relation = 'the second is newer' | 'neither is newer' | 'each is newer than the other';
type Pair = readonly [older: string, newer: string];

const RELATION: Readonly<Record<Order, Relation>> = {
	'whole numbers': 'the second is newer',
	fractions: 'the second is newer',
	'negative numbers': 'the second is newer',
	'one number spelled twice': 'neither is newer',
	instants: 'the second is newer',
	'one instant spelled twice': 'neither is newer',
	'tokens without an order': 'each is newer than the other',
	'a token beside a number or an instant': 'each is newer than the other'
};
const PAIRS: Readonly<Record<Order, readonly Pair[]>> = {
	'whole numbers': [
		['0', '1'],
		['9', '10'],
		['009', '10'],
		['19', '20'],
		// past what a double holds
		['9007199254740992', '9007199254740993'],
		['99999999999999999999', '100000000000000000000']
	],
	fractions: [
		['1.5', '1.7'],
		['0.05', '0.5'],
		['1', '1.01'],
		['1.09', '1.1'],
		['1.10', '1.11'],
		['1.9', '2'],
		['1.9', '10.1']
	],
	'negative numbers': [
		['-1', '0'],
		['-1', '1'],
		['-0.5', '0'],
		['-0.5', '0.2'],
		['-2', '-1'],
		['-10', '-2'],
		['-10', '-007'],
		['-1.7', '-1.5'],
		['-1.5', '-1']
	],
	'one number spelled twice': [
		['7', '7'],
		['1', '1.0'],
		['1.50', '1.5'],
		['007', '7'],
		['-0', '0'],
		['-0.0', '0'],
		['-1.0', '-1']
	],
	instants: [
		['2026-12-31T23:59:59Z', '2027-01-01T00:00:00Z'],
		['2027-01-01T00:00:00.001Z', '2027-01-01T00:00:00.002Z'],
		['2027-01-01', '2027-01-02'],
		['2027-01-01', '2027-01-01T00:00:01Z'],
		// by the moment, not by the text
		['2027-01-01T09:00:00+08:00', '2027-01-01T02:00:00Z']
	],
	'one instant spelled twice': [
		['2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z'],
		['2027-01-01T00:00:00Z', '2027-01-01T00:00:00.000Z'],
		['2027-01-01T08:00:00+08:00', '2027-01-01T00:00:00Z']
	],
	// Each of these reads as a date and is no ISO instant. The checker cannot read a text that is no date at all, such as an
	// etag, except beside itself; the kernel treats both alike.
	'tokens without an order': [
		['Fri, 01 Jan 2027 00:00:00 GMT', 'Sat, 02 Jan 2027 00:00:00 GMT'],
		['2027-01', '2027-02'],
		['+002027-01-01T00:00:00.000Z', '+002027-01-02T00:00:00.000Z']
	],
	'a token beside a number or an instant': [
		['2027', 'Fri, 01 Jan 2027 00:00:00 GMT'],
		['2027', '2026-05-01T00:00:00Z'],
		['2027-01-01T00:00:00Z', 'Sat, 02 Jan 2027 00:00:00 GMT'],
		['2027-01-01T00:00:00Z', '2026-12']
	]
};

let order: Order = 'whole numbers';

export function compare(next: Order) {
	order = next;
}

export function everyPairIsOrderedAsItShouldBe() {
	const due = RELATION[order];
	return PAIRS[order].every(
		([older, newer]) =>
			remoteVersionNewer(newer, older) === (due !== 'neither is newer') &&
			remoteVersionNewer(older, newer) === (due === 'each is newer than the other')
	);
}

/** What is held already is never news, whatever kind of version it is. */
export function aVersionIsNeverNewerThanItself() {
	return ['"a1"', ...PAIRS[order].flat()].every((version) => !remoteVersionNewer(version, version));
}
