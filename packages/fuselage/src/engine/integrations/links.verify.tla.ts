// Direct-import formal verification of production `links.kernel.ts`.
// One link, of a kind whose writes move the account's epoch or not, is opened, reports, writes, reconciles, is retired
// by a new import start, paired and closed, while another host may open the same account at any moment.
// Proves, over every interleaving:
// 1. A replaced link sends no credential write and imports nothing, and none of its writes lands.
// 2. A link's epoch only rises, and while no other host opened the account it is the store's: the link's own writes,
//    whenever they land (while it still opens, too), never fence it.
// 3. A write sent before the account was opened again never lands after it.
// 4. A reconcile has nothing to ask only when no message moved since the last one; a line the host kept is no connect.
// 5. An account is paired in place, or from its stored credentials, only while this link still holds it.
// The store is modelled as its statement is written: a write lands only under the account's epoch (`credentials.ts`).
// A link's writes take turns (`Held.writes`), so one is under way at a time.
import {
	importVerdict,
	keepsCredentials,
	movedLife,
	openedLife,
	pairsInPlace,
	reconciles,
	reconcilingLife,
	replacedLife,
	reportedLife,
	resumedLife,
	retiredLife,
	writeEpoch,
	writtenLife,
	type LinkLife
} from './links.kernel.ts';

type Fault = 'none' | 'replaced_wrote' | 'regressed' | 'late' | 'imported' | 'missed' | 'pairing';

const EPOCHS = 4;

/** The account's epoch in the store. */
let store = 1;
/** Whether each write of this link moves the epoch (a request link). */
let rotates = false;
let life: LinkLife | null = null;
/** The epoch of the write under way, and whether the link that sent it was closed since. */
let sent: { readonly epoch: string | null; readonly closed: boolean } | null = null;
/** Another host opened the account after this link did. */
let taken = false;
let connected = false;
/** Whether the provider answered its opening, or said the host kept the line and has not reported since. */
let line: 'opening' | 'kept' | 'answered' = 'opening';
/** A message moved since the last reconcile began. */
let news = true;
let retired = false;
let fault: Fault = 'none';

const epochOf = (at: LinkLife | null): number =>
	at === null || at.state === 'replaced' ? 0 : Number(at.epoch);
const move = (next: LinkLife) => {
	if (next.state !== 'replaced' && epochOf(next) < epochOf(life)) fault = 'regressed';
	life = next;
};
const open = (moves: boolean) => {
	store += 1;
	rotates = moves;
	life = openedLife(String(store));
	taken = false;
	connected = false;
	line = 'opening';
	news = true;
	retired = false;
};
const close = () => {
	life = null;
	if (sent !== null) sent = { ...sent, closed: true };
};

export function opens(moves: boolean) {
	if (life === null && store < EPOCHS) open(moves);
}

export function closes() {
	close();
}

export function anotherHostOpens() {
	if (store >= EPOCHS) return;
	store += 1;
	taken = true;
}

export function writeBegins() {
	if (life === null || sent !== null) return;
	const write = writeEpoch(life);
	if ((write.kind === 'fenced') !== (life.state === 'replaced')) fault = 'replaced_wrote';
	if (write.kind === 'write') sent = { epoch: write.epoch, closed: false };
}

export function writeLands() {
	if (sent === null || (rotates && store >= EPOCHS + 1)) return;
	const { epoch, closed } = sent;
	sent = null;
	if (epoch === String(store)) {
		if (closed && life !== null) fault = 'late';
		if (!closed && life?.state === 'replaced') fault = 'replaced_wrote';
		if (rotates) store += 1;
		if (!closed && life !== null) move(writtenLife(life, epoch, String(store)));
	} else if (!closed && life !== null) {
		const next = replacedLife(life);
		if (next === undefined) fault = 'replaced_wrote';
		else move(next);
	}
}

/** The provider answered its opening: with a line the host kept connected, or one that connects anew. */
export function openAnswers(resumed: boolean) {
	if (life === null || line !== 'opening') return;
	if (resumed) move(resumedLife(life));
	line = resumed ? 'kept' : 'answered';
}

export function reports(now: boolean) {
	if (life === null) return;
	const reported = reportedLife(life, { was: connected, now });
	const wants = life.state !== 'replaced' && now && !connected && line !== 'kept';
	if (reported.connect !== wants) fault = 'missed';
	move(reported.life);
	if (life.state === 'replaced') return;
	connected = now;
	if (line === 'kept') line = 'answered';
}

export function messageArrives() {
	if (life === null) return;
	const verdict = importVerdict(life);
	const wants = life.state === 'replaced' ? 'fenced' : retired ? 'source_changed' : 'import';
	if (verdict !== wants) fault = 'imported';
	if (verdict !== 'import') return;
	move(movedLife(life));
	news = true;
}

/** A reconcile starts only once the provider answered. */
export function reconcileBegins(finds: boolean) {
	if (life === null || line === 'opening') return;
	const up = life.state !== 'replaced' && !retired && connected;
	if (reconciles(life, connected) !== up) fault = 'missed';
	const next = reconcilingLife(life, connected);
	if ((next !== undefined) !== (up && news)) fault = 'missed';
	if (next === undefined) return;
	news = finds;
	move(finds ? movedLife(next) : next);
}

export function importStartChanges() {
	if (life === null) return;
	retired = true;
	move(retiredLife(life));
}

export function pairs(provider: 'own' | 'other', database: boolean) {
	if (store >= EPOCHS) return;
	const standing = life;
	const replaced = standing?.state === 'replaced';
	if (standing !== null) {
		const inPlace = pairsInPlace({ life: standing, provider: 'own' }, { provider, database });
		if (inPlace !== (!replaced && provider === 'own' && !database)) fault = 'pairing';
		if (inPlace) return;
	}
	close();
	const keeps = keepsCredentials(standing ?? undefined, 'own', provider);
	if (keeps !== (!replaced && provider === 'own')) fault = 'pairing';
	open(rotates);
}

export function aReplacedLinkNeverWritesOrImports() {
	return fault !== 'replaced_wrote' && fault !== 'imported';
}

export function theEpochOnlyRises() {
	return fault !== 'regressed' && epochOf(life) <= store;
}

/** While it alone has the account, a link's next write goes out under the store's epoch. */
export function neverFencedByItsOwnWrite() {
	return life === null || taken || (life.state !== 'replaced' && epochOf(life) === store);
}

export function aLateWriteNeverLands() {
	return fault !== 'late';
}

export function reconcilesWhateverMoved() {
	return fault !== 'missed';
}

export function pairsOnlyWhatItHolds() {
	return fault !== 'pairing';
}
