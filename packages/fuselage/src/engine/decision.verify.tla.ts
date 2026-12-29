// Direct-import formal verification of production `decision.kernel.ts`.
// Proves order-independent deny-precedence in `mergeAccessVerdicts`, non-bypassability of conversation RLS for
// admins in `planFileReadRoute`, exact `FileRef.id` extraction & requested-set containment in `advanceFileReadGrant`,
// re-binding denial on bound uploads in `admitFileWrite`, and `isDecisionFailure` soundness.
import {
	advanceFileReadGrant,
	admitFileWrite,
	extractFileRefIds,
	isDecisionFailure,
	isFileRef,
	mergeAccessVerdicts,
	planFileReadRoute,
	type AccessVerdict,
	type FileReadActorKind
} from './decision.kernel.ts';

type OwnerCase = 'conv_in' | 'conv_out' | 'auto' | 'import' | 'model_file' | 'unknown';
type FileId = 'f1' | 'f2' | 'f3';

let leftIds: FileId[] = ['f1', 'f2'];
let readableIds: FileId[] = [];
let uploadBound = false;
let uploadReadable = false;

let verdictViolated = false;
let routeViolated = false;
let unrequestedGranted = false;
let writeViolated = false;
let failureViolated = false;

const ownerStringOf = (c: OwnerCase): string => {
	switch (c) {
		case 'conv_in':
			return 'sys_conversation.inputs';
		case 'conv_out':
			return 'sys_conversation.outputs';
		case 'auto':
			return 'invoice_digest';
		case 'import':
			return 'orders.$import';
		case 'model_file':
			return 'orders.receipt';
		case 'unknown':
			return 'orders.status';
	}
};

export function checkVerdicts(a: AccessVerdict, b: AccessVerdict, failedResult: boolean) {
	const fwd = mergeAccessVerdicts([a, b]);
	const rev = mergeAccessVerdicts([b, a]);
	if (fwd !== rev) verdictViolated = true;
	if ((a === 'deny' || b === 'deny') && fwd !== 'deny') verdictViolated = true;
	if (a !== 'deny' && b !== 'deny' && (a === 'allow' || b === 'allow') && fwd !== 'allow') {
		verdictViolated = true;
	}
	if (a === 'abstain' && b === 'abstain' && fwd !== 'deny') verdictViolated = true;

	const sample = failedResult ? { kind: 'unavailable', message: 'down' } : { answers: {} };
	if (isDecisionFailure(sample) !== failedResult) failureViolated = true;
}

export function checkRoute(actor: FileReadActorKind, admin: boolean, owner: OwnerCase) {
	const ownerStr = ownerStringOf(owner);
	const route = planFileReadRoute({
		owner: ownerStr,
		actorKind: actor,
		isAdmin: admin,
		isAutomationOwner: owner === 'auto',
		model:
			owner === 'import' || owner === 'model_file' || owner === 'unknown' ? 'orders' : undefined,
		field:
			owner === 'import'
				? '$import'
				: owner === 'model_file'
					? 'receipt'
					: owner === 'unknown'
						? 'status'
						: undefined,
		isModelFileField: owner === 'model_file'
	});
	if ((owner === 'conv_in' || owner === 'conv_out') && route.kind !== 'conversation') {
		routeViolated = true;
	}
	if (!admin && owner === 'import' && actor !== 'member' && route.kind !== 'deny') {
		routeViolated = true;
	}
	if (!admin && owner === 'unknown' && route.kind !== 'deny') {
		routeViolated = true;
	}
}

export function applyGrantFromRow(candidate: FileId, spoofedExtraKey: boolean) {
	const leaf = spoofedExtraKey
		? { id: candidate, name: 'doc.pdf', mime: 'application/pdf', evil: 'x' }
		: { id: candidate, name: 'doc.pdf', mime: 'application/pdf' };
	if (isFileRef(leaf) === spoofedExtraKey) unrequestedGranted = true;
	const extracted = extractFileRefIds({ nested: [leaf] });
	const next = advanceFileReadGrant(new Set(leftIds), new Set(readableIds), extracted);
	for (const id of next.readable) {
		if (id !== 'f1' && id !== 'f2') unrequestedGranted = true;
	}
	leftIds = [...next.left].filter((x): x is FileId => x === 'f1' || x === 'f2' || x === 'f3');
	readableIds = [...next.readable].filter(
		(x): x is FileId => x === 'f1' || x === 'f2' || x === 'f3'
	);
}

export function resetFileTracker() {
	leftIds = ['f1', 'f2'];
	readableIds = [];
}

export function transitionUpload(
	bound: boolean,
	readable: boolean,
	mine: boolean,
	sameOwner: boolean
) {
	uploadBound = bound;
	uploadReadable = readable;
	const decision = admitFileWrite({
		storedField: sameOwner ? 'orders.receipt' : 'other.doc',
		targetOwner: 'orders.receipt',
		isMine: mine,
		isBound: bound,
		isReadable: readable
	});
	if (bound && !readable && decision !== 'deny') writeViolated = true;
	if (mine && sameOwner && !bound && decision !== 'own_fresh') writeViolated = true;
	if (
		!(mine && sameOwner && !bound) &&
		(readable ? decision !== 'readable' : decision !== 'deny')
	) {
		writeViolated = true;
	}
}

export function denyAlwaysTakesPrecedenceAndCommutes() {
	return !verdictViolated && !failureViolated && leftIds.length <= 2;
}

export function conversationNeverAdminBypassedAndUnknownDenied() {
	return !routeViolated && readableIds.length <= 2;
}

export function fileReadGrantConservesRequestedIdsAndRejectsSpoofedRefs() {
	if (unrequestedGranted) return false;
	const overlap = leftIds.some((id) => readableIds.includes(id));
	return !overlap && leftIds.length + readableIds.length === 2;
}

export function boundUploadsNeverRebindWithoutReadAccess() {
	if (writeViolated) return false;
	const res = admitFileWrite({
		storedField: 'orders.receipt',
		targetOwner: 'orders.receipt',
		isMine: true,
		isBound: uploadBound,
		isReadable: uploadReadable
	});
	if (!uploadBound) return res === 'own_fresh';
	return uploadReadable ? res === 'readable' : res === 'deny';
}
