// Direct-import formal verification of production `decision.kernel.ts`, its answers one by one.
// Who reads a file by which rule, which values name a file, and which asked files a caller may read: each answer is held
// against the one written here, so a kernel that lets nobody read anything fails as one that lets everybody does.
import {
	admitFileWrite,
	advanceFileReadGrant,
	extractFileRefIds,
	isDecisionFailure,
	isFileRef,
	mergeAccessVerdicts,
	planFileReadRoute,
	type FileReadActorKind
} from './decision.kernel.ts';

type Owner =
	| 'sys_conversation.inputs'
	| 'sys_conversation.outputs'
	| 'digest'
	| 'orders.$import'
	| 'orders.$export'
	| 'orders.receipt'
	| 'orders.status'
	| 'gone';
type FileId = 'a' | 'b' | 'c' | 'other';
type Value =
	| 'file'
	| 'file as uploaded'
	| 'no id'
	| 'no name'
	| 'no mime'
	| 'mime alone'
	| 'number for an id'
	| 'one key too many'
	| 'text'
	| 'nothing'
	| 'list of a file'
	| 'record of files'
	| 'one file twice'
	| 'bytes';

const file = (id: string) => ({ id, name: 'receipt.pdf', mime: 'application/pdf' });
/** Whether each value is a file, and the files it names at any depth. */
const VALUES: Readonly<
	Record<Value, { readonly value: unknown; readonly isFile: boolean; readonly names: string }>
> = {
	file: { value: file('a'), isFile: true, names: 'a' },
	'file as uploaded': {
		value: { ...file('a'), size: 3, bytes: 3, sha256: 'f00d' },
		isFile: true,
		names: 'a'
	},
	'no id': { value: { name: 'x', mime: 'y' }, isFile: false, names: '' },
	'no name': { value: { id: 'a', mime: 'y' }, isFile: false, names: '' },
	'no mime': { value: { id: 'a', name: 'x' }, isFile: false, names: '' },
	'mime alone': { value: { mime: 'y' }, isFile: false, names: '' },
	'number for an id': { value: { ...file('a'), id: 7 }, isFile: false, names: '' },
	'one key too many': { value: { ...file('a'), owner: 'x' }, isFile: false, names: '' },
	text: { value: 'a', isFile: false, names: '' },
	nothing: { value: null, isFile: false, names: '' },
	'list of a file': { value: [file('a')], isFile: false, names: 'a' },
	'record of files': {
		value: { first: file('a'), rest: [{ second: file('b') }, 'c', null], count: 2 },
		isFile: false,
		names: 'a, b'
	},
	'one file twice': { value: [file('a'), { again: file('a') }], isFile: false, names: 'a' },
	bytes: { value: new Uint8Array([1, 2]), isFile: false, names: '' }
};

type Reader = 'member' | 'other' | 'administrator';
const same = (route: string): Readonly<Record<Reader, string>> => ({
	member: route,
	other: route,
	administrator: route
});
/** The rule each reader's access is judged by. Only a conversation's files are judged for an administrator too. */
const ROUTES: Readonly<Record<Owner, Readonly<Record<Reader, string>>>> = {
	'sys_conversation.inputs': same('conversation inputs'),
	'sys_conversation.outputs': same('conversation outputs'),
	digest: { ...same('automation_runs'), administrator: 'admin_allow_all' },
	'orders.$import': { member: 'member_transfer', other: 'deny', administrator: 'admin_allow_all' },
	'orders.$export': { member: 'member_transfer', other: 'deny', administrator: 'admin_allow_all' },
	'orders.receipt': {
		...same('model_file_field orders.receipt'),
		administrator: 'admin_allow_all'
	},
	'orders.status': { ...same('deny'), administrator: 'admin_allow_all' },
	gone: { ...same('deny'), administrator: 'admin_allow_all' }
};

type Edge = 0 | 1 | 2 | 3;
/** What several rules say of one access, and what they come to. */
const VERDICTS: readonly (readonly [
	verdicts: Parameters<typeof mergeAccessVerdicts>[0],
	merged: 'allow' | 'deny'
])[] = [
	[[], 'deny'],
	[['allow'], 'allow'],
	[['allow', 'abstain', 'deny'], 'deny'],
	[['abstain', 'allow', 'abstain'], 'allow']
];
/** An answer, and whether it says that nothing could be decided. */
const ANSWERS: readonly (readonly [
	answer: Parameters<typeof isDecisionFailure>[0],
	failed: boolean
])[] = [
	[{ kind: 'unavailable' }, true],
	[{}, false]
];

let owner: Owner = 'gone';
let actor: FileReadActorKind = 'member';
let admin = false;
let value: Value = 'nothing';
let edge: Edge = 0;
/** A caller asks for three files; what was found so far, and what the kernel made of it. */
let found: readonly FileId[] = [];
let left: readonly string[] = ['a', 'b', 'c'];
let readable: readonly string[] = [];
let remaining = true;

export function askRoute(of: Owner, by: FileReadActorKind, asAdmin: boolean) {
	owner = of;
	actor = by;
	admin = asAdmin;
	value = 'nothing';
	edge = 0;
	found = [];
	left = ['a', 'b', 'c'];
	readable = [];
	remaining = true;
}

export function askValue(next: Value) {
	value = next;
	edge = 0;
	owner = 'gone';
	actor = 'member';
	admin = false;
	found = [];
	left = ['a', 'b', 'c'];
	readable = [];
	remaining = true;
}

export function askEdge(next: Edge) {
	edge = next;
	owner = 'gone';
	actor = 'member';
	admin = false;
	value = 'nothing';
	found = [];
	left = ['a', 'b', 'c'];
	readable = [];
	remaining = true;
}

export function find(one: FileId, another: FileId) {
	owner = 'gone';
	actor = 'member';
	admin = false;
	value = 'nothing';
	edge = 0;
	const next = advanceFileReadGrant(new Set(left), new Set(readable), [one, another]);
	left = [...next.left].sort();
	readable = [...next.readable].sort();
	remaining = next.remaining;
	found = (['a', 'b', 'c', 'other'] as const).filter(
		(id) => id === one || id === another || found.includes(id)
	);
}

export function aFileIsJudgedByTheRuleOfItsOwner() {
	const [model, field] = owner.split('.');
	const route = planFileReadRoute({
		owner,
		actorKind: actor,
		isAdmin: admin,
		isAutomationOwner: owner === 'digest',
		model,
		field,
		isModelFileField: owner === 'orders.receipt'
	});
	const given =
		route.kind === 'conversation'
			? `conversation ${route.channel}`
			: route.kind === 'model_file_field'
				? `model_file_field ${route.model}.${route.field}`
				: route.kind;
	return given === ROUTES[owner][admin ? 'administrator' : actor === 'member' ? 'member' : 'other'];
}

export function aValueNamesExactlyItsFiles() {
	const { value: given, isFile, names } = VALUES[value];
	return isFileRef(given) === isFile && extractFileRefIds(given).join(', ') === names;
}

/** A found file that was asked for becomes readable and is judged no more; one nobody asked for changes nothing. */
export function exactlyTheAskedFilesThatWereFoundAreReadable() {
	const asked = ['a', 'b', 'c'] as const;
	return (
		readable.join() === asked.filter((id) => found.includes(id)).join() &&
		left.join() === asked.filter((id) => !found.includes(id)).join()
	);
}

export function theSearchEndsWithTheLastAskedFile() {
	return remaining === !(found.includes('a') && found.includes('b') && found.includes('c'));
}

export function verdictsAndWritesAtTheirEdges() {
	const verdicts = VERDICTS[edge];
	const answer = ANSWERS[edge % ANSWERS.length];
	return (
		verdicts !== undefined &&
		mergeAccessVerdicts(verdicts[0]) === verdicts[1] &&
		answer !== undefined &&
		isDecisionFailure(answer[0]) === answer[1] &&
		// a file stored nowhere is nobody's to write, readable or not
		admitFileWrite({
			storedField: '',
			targetOwner: 'orders.receipt',
			isMine: true,
			isBound: false,
			isReadable: edge % 2 === 0
		}) === 'deny'
	);
}
