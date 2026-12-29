// Pure zero-dependency decision failure, access-verdict deny-precedence merge, and FileRef RLS authorization kernel
// (`decision.ts` and `decision.verify.tla.ts`).

export type FileRefLike = Readonly<{
	readonly id: string;
	readonly name: string;
	readonly mime: string;
}>;

export type AccessVerdict = 'allow' | 'deny' | 'abstain';

export type FileReadActorKind = 'member' | 'visitor' | 'api_key' | 'system' | 'envoy';

export type FileReadRouteInput = Readonly<{
	readonly owner: string;
	readonly actorKind: FileReadActorKind;
	readonly isAdmin: boolean;
	readonly isAutomationOwner: boolean;
	readonly model?: string | undefined;
	readonly field?: string | undefined;
	readonly isModelFileField: boolean;
}>;

export type FileReadRoute =
	| { readonly kind: 'conversation'; readonly channel: 'inputs' | 'outputs' }
	| { readonly kind: 'admin_allow_all' }
	| { readonly kind: 'automation_runs' }
	| { readonly kind: 'member_transfer' }
	| { readonly kind: 'model_file_field'; readonly model: string; readonly field: string }
	| { readonly kind: 'deny' };

export type FileWriteAdmissionInput = Readonly<{
	readonly storedField: string;
	readonly targetOwner: string;
	readonly isMine: boolean;
	readonly isBound: boolean;
	readonly isReadable: boolean;
}>;

const FILE_KEYS: ReadonlySet<string> = new Set(['id', 'name', 'mime', 'size', 'bytes', 'sha256']);

const isPlainRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
	typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);

/** Recognises a `FileRef` leaf crossing the guest boundary (`{ id, name, mime }` with optional upload metadata). */
export function isFileRef(v: unknown): v is FileRefLike {
	if (!isPlainRecord(v)) return false;
	return (
		typeof v['id'] === 'string' &&
		typeof v['name'] === 'string' &&
		typeof v['mime'] === 'string' &&
		Object.keys(v).every((k) => FILE_KEYS.has(k))
	);
}

/** Collects every distinct `FileRef.id` referenced anywhere inside an arbitrarily nested value. */
export function extractFileRefIds(value: unknown): readonly string[] {
	const out = new Set<string>();
	const visit = (v: unknown): void => {
		if (isFileRef(v)) {
			out.add(v.id);
			return;
		}
		if (Array.isArray(v)) {
			for (const item of v) visit(item);
			return;
		}
		if (isPlainRecord(v)) {
			for (const item of Object.values(v)) visit(item);
		}
	};
	visit(value);
	return [...out];
}

/** Distinguishes a `FacilityError` decision failure from a successful `DecisionResult`. */
export function isDecisionFailure(result: Readonly<Record<string, unknown>>): boolean {
	return 'kind' in result;
}

/**
 * Order-independent deny-precedence, deny-by-default verdict merge:
 * any `'deny'` absorbs every `'allow'`; otherwise `'allow'` requires at least one explicit `'allow'`.
 */
export function mergeAccessVerdicts(verdicts: readonly AccessVerdict[]): 'allow' | 'deny' {
	let allowed = false;
	for (const verdict of verdicts) {
		if (verdict === 'deny') return 'deny';
		if (verdict === 'allow') allowed = true;
	}
	return allowed ? 'allow' : 'deny';
}

/**
 * Routes a `readableFiles` RLS check by owner namespace.
 * Conversation files (`sys_conversation.inputs` / `sys_conversation.outputs`) always enforce conversation
 * participant/channel rules and never grant blanket admin bypass; unknown owners fail closed (`deny`).
 */
export function planFileReadRoute(input: FileReadRouteInput): FileReadRoute {
	if (input.owner === 'sys_conversation.inputs') {
		return { kind: 'conversation', channel: 'inputs' };
	}
	if (input.owner === 'sys_conversation.outputs') {
		return { kind: 'conversation', channel: 'outputs' };
	}
	if (input.isAdmin) {
		return { kind: 'admin_allow_all' };
	}
	if (input.isAutomationOwner) {
		return { kind: 'automation_runs' };
	}
	if (input.field === '$import' || input.field === '$export') {
		return input.actorKind === 'member' ? { kind: 'member_transfer' } : { kind: 'deny' };
	}
	if (input.model !== undefined && input.field !== undefined && input.isModelFileField) {
		return { kind: 'model_file_field', model: input.model, field: input.field };
	}
	return { kind: 'deny' };
}

/**
 * Monotonic grant-set transition for `readableFiles`: promotes only exact requested IDs currently in `left`
 * into `readable` (never minting unrequested IDs), returning whether unjudged IDs remain.
 */
export function advanceFileReadGrant(
	left: ReadonlySet<string>,
	readable: ReadonlySet<string>,
	found: Iterable<string>
): {
	readonly left: ReadonlySet<string>;
	readonly readable: ReadonlySet<string>;
	readonly remaining: boolean;
} {
	const nextLeft = new Set(left);
	const nextReadable = new Set(readable);
	for (const id of found) {
		if (nextLeft.delete(id)) nextReadable.add(id);
	}
	return { left: nextLeft, readable: nextReadable, remaining: nextLeft.size > 0 };
}

/**
 * Admits writing a `FileRef` into `targetOwner`:
 * 1. Fresh unbound upload owned by the caller for the exact `targetOwner` -> `'own_fresh'`.
 * 2. Otherwise requires an existing non-empty `storedField` where the caller already passes `readableFiles` -> `'readable'`.
 * 3. A bound upload whose holding row the caller no longer reads is denied (`'deny'`).
 */
export function admitFileWrite(input: FileWriteAdmissionInput): 'own_fresh' | 'readable' | 'deny' {
	if (input.isMine && input.storedField === input.targetOwner && !input.isBound) {
		return 'own_fresh';
	}
	if (input.storedField !== '' && input.isReadable) {
		return 'readable';
	}
	return 'deny';
}
