// Direct-import formal verification of production `turn-machine.kernel.ts`: what a turn takes from the input it claims.
// A turn claims up to two rounds of a sender's messages, none, one or two at a time, in every mode, with a plan being
// drafted or not, and with the chat's typing off, due or shown.
// Proves:
// 1. The newest message decides the mode, and while a plan is drafted an ordinary one only goes on planning.
// 2. The turn acts for the newest sender named, and for the one before when no message names any.
// 3. The turn holds exactly the messages of its newest claim, and a claim of none changes nothing.
// 4. New input makes typing due where it was off, and leaves typing already shown alone.
import type { As, MessageRow } from './schema.ts';
import { TurnState, type Typing } from './turn-machine.kernel.ts';

type Mode = 'agent' | 'plan' | 'compact' | 'unsaid';
type Sender = 'ann' | 'ben' | 'cat' | 'unnamed';
type Said = { readonly mode: Mode; readonly by: Sender };
type Claim = { readonly said: readonly Said[]; readonly drafting: boolean };

/** What the newest message's mode makes of the turn: with no plan being drafted, and with one. */
const MODES: Readonly<Record<Mode, readonly [free: string, drafting: string]>> = {
	agent: ['agent', 'plan'],
	unsaid: ['agent', 'plan'],
	plan: ['plan', 'plan'],
	compact: ['compact', 'compact']
};
const AS: Readonly<Record<Sender, As | null>> = {
	ann: { member: 'ann' },
	ben: { member: 'ben' },
	cat: { member: 'cat' },
	unnamed: null
};
/** What typing became once input was heard. */
const TYPING = { Off: 'Due', Due: 'Due', Showing: 'Showing' };

let claims: readonly Claim[] = [];
let startedFor: Sender = 'unnamed';
let typing: Typing['_tag'] = 'Due';

/** Typing as the chat shows it; `hear` never touches the fiber that renews it, nor what takes it back. */
const typingOf = (tag: Typing['_tag']): Typing =>
	tag === 'Showing'
		? {
				_tag: tag,
				get shown(): never {
					throw new Error('unused');
				},
				get stop(): never {
					throw new Error('unused');
				}
			}
		: { _tag: tag };
const rowOf = ({ mode, by }: Said, id: string): MessageRow => ({
	id,
	conversation: 'c',
	seq: 1,
	role: 'user',
	content: null,
	text: 'hello',
	state: 'consumed',
	mode: mode === 'unsaid' ? null : mode,
	as: AS[by],
	author: null,
	meta: null,
	supersedes: null,
	turn: 't'
});
const idsOf = (claim: Claim, at: number) => claim.said.map((_, n) => `m${at}.${n}`);

export function starts(how: 'for nobody yet' | 'typing off' | 'typing shown') {
	if (claims.length > 0) return;
	startedFor = how === 'for nobody yet' ? 'unnamed' : 'ann';
	typing = how === 'for nobody yet' ? 'Due' : how === 'typing off' ? 'Off' : 'Showing';
}

export function claimsNothing() {
	if (claims.length === 2) return;
	claims = [...claims, { said: [], drafting: true }];
}

export function claimsOne(mode: Mode, drafting: boolean) {
	if (claims.length === 2) return;
	claims = [...claims, { said: [{ mode, by: 'ben' }], drafting }];
}

/** A message the engine wrote names no sender. */
export function claimsOneUnnamed() {
	if (claims.length === 2) return;
	claims = [...claims, { said: [{ mode: 'agent', by: 'unnamed' }], drafting: false }];
}

/** Only the newest one's mode counts. */
export function claimsTwo(older: 'ben' | 'unnamed', newer: 'cat' | 'unnamed') {
	if (claims.length === 2) return;
	const first: Said = { mode: 'compact', by: older };
	claims = [...claims, { said: [first, { mode: 'plan', by: newer }], drafting: false }];
}

const lived = () => {
	const as = AS[startedFor];
	const state = new TurnState(as === null ? {} : { as });
	state.typing = typingOf(typing);
	const heard = claims.map((claim, at) => {
		const ids = idsOf(claim, at);
		return state.hear(
			claim.said.map((said, n) => rowOf(said, ids[n] ?? '')),
			claim.drafting
		);
	});
	return { state, heard };
};
const newestClaim = () => claims.findLast(({ said }) => said.length > 0);

export function aClaimIsHeardExactlyWhenItHoldsAMessage() {
	const { heard } = lived();
	return claims.every(({ said }, at) => heard[at] === said.length > 0);
}

export function theNewestMessageDecidesTheMode() {
	const claim = newestClaim(),
		newest = claim?.said.at(-1);
	const expected =
		claim === undefined || newest === undefined
			? 'agent'
			: MODES[newest.mode][claim.drafting ? 1 : 0];
	return lived().state.mode === expected;
}

export function theTurnActsForTheNewestSenderNamed() {
	const named = claims.flatMap(({ said }) => said).findLast(({ by }) => by !== 'unnamed');
	const { as } = lived().state;
	const acting = as !== null && 'member' in as ? as.member : 'unnamed';
	return acting === (named?.by ?? startedFor);
}

/** `opened` and `lookedUp` are the same list until input is heard: a turn that heard nothing opens and looks up nothing. */
export function theTurnHoldsItsNewestClaim() {
	const { state } = lived();
	const at = claims.findLastIndex(({ said }) => said.length > 0),
		claim = claims[at];
	const expected = claim === undefined ? [] : idsOf(claim, at);
	return (
		state.inputs.join() === expected.join() &&
		(state.inputs === state.opened) === (claim === undefined) &&
		(state.inputs === state.lookedUp) === (claim === undefined)
	);
}

export function newInputMakesTypingDueWhereItWasOff() {
	return lived().state.typing._tag === (newestClaim() === undefined ? typing : TYPING[typing]);
}
