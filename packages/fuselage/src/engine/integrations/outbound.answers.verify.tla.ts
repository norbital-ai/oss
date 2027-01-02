// Direct-import formal verification of production `outbound.kernel.ts`, its answers one by one.
// Every way an attempt can end without a receipt is put to the kernel on the first, a middle, the last and a later attempt,
// before a handoff and after one, beside the whole answer written here: what is tried again and who hears of it, what may
// have arrived, what failed. Then how long a retry waits, what an attempt begins with, and when delivery runs again.
import {
	claimedHandoff,
	handoff,
	hands,
	MAX_ATTEMPTS,
	nextDelivery,
	PARKED_MS,
	retryWaitMs,
	unsent,
	type Handoff,
	type SendEnd
} from './outbound.kernel.ts';

type Answer = readonly [given: string, due: string];
type Question = SendEnd | 'waits' | 'how an attempt begins' | 'the next delivery';

/** What the first, second, seventh, eighth and ninth attempt leaves of a message that ended so. */
const left = (end: SendEnd, holds: Handoff): string =>
	[1, 2, 7, 8, 9]
		.map((attempt) => {
			const answer = unsent(end, holds, attempt);
			return answer.to === 'queued' && answer.told ? 'queued and told' : answer.to;
		})
		.join(', ');

const TRIED_AGAIN = 'queued and told, queued, queued';
const EACH = (to: string): string => Array.from({ length: 5 }, () => to).join(', ');

const answers = (question: Question): readonly Answer[] => {
	switch (question) {
		case 'link_down':
			return [
				[left(question, 'none'), EACH('parked')],
				[left(question, 'once'), EACH('parked')],
				[left(question, 'repeatable'), EACH('parked')]
			];
		case 'refused':
		case 'invalid':
		case 'unavailable':
			// it does not have the message, whatever it was handed
			return [
				[left(question, 'none'), EACH('failed')],
				[left(question, 'once'), EACH('failed')],
				[left(question, 'repeatable'), EACH('failed')]
			];
		case 'refused_for_now':
			return [
				[left(question, 'none'), `${TRIED_AGAIN}, failed, failed`],
				[left(question, 'once'), `${TRIED_AGAIN}, failed, failed`],
				[left(question, 'repeatable'), `${TRIED_AGAIN}, failed, failed`]
			];
		case 'fenced':
			return [
				[left(question, 'none'), EACH('failed')],
				[left(question, 'once'), EACH('uncertain')],
				[left(question, 'repeatable'), EACH('uncertain')]
			];
		case 'unclear':
			return [
				// its files were slow, or the database was: the provider was never asked
				[left(question, 'none'), `${TRIED_AGAIN}, failed, failed`],
				[left(question, 'once'), EACH('uncertain')],
				[left(question, 'repeatable'), `${TRIED_AGAIN}, uncertain, uncertain`]
			];
		case 'waits':
			return [
				[
					Array.from({ length: 10 }, (_, i) => retryWaitMs(i + 1)).join(' '),
					'1000 2000 4000 8000 16000 32000 64000 128000 256000 300000'
				],
				[String(PARKED_MS), '86400000'],
				[String(MAX_ATTEMPTS), '8']
			];
		case 'how an attempt begins':
			return [
				[claimedHandoff('queued', false), 'none'],
				[claimedHandoff('queued', true), 'none'],
				[claimedHandoff('sending', false), 'once'],
				[claimedHandoff('sending', true), 'repeatable'],
				[`${handoff(false)}, ${handoff(true)}`, 'once, repeatable'],
				[`${hands('none')}, ${hands('once')}, ${hands('repeatable')}`, 'true, false, true']
			];
		case 'the next delivery':
			return [
				[String(nextDelivery('exhausted', 100, undefined)), '100'],
				[String(nextDelivery('exhausted', 100, 500)), '100'],
				[String(nextDelivery('drained', 100, 500)), '500'],
				[String(nextDelivery('drained', 100, 101)), '101'],
				[String(nextDelivery('drained', 100, undefined)), 'undefined']
			];
	}
};

let question: Question = 'link_down';

export function ask(next: Question) {
	question = next;
}

export function everyAnswerIsTheOneDue() {
	return answers(question).every(([given, due]) => given === due);
}
