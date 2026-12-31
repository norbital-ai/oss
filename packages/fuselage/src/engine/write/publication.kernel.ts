// Pure zero-dependency rule for what the live hub hears of a commit statement that was sent (`../callables/index.ts`
// and `publication.verify.tla.ts`), decided from how the statement's call ended.

/**
 * What the hub hears, with what the act goes on with. `rows`: the answer arrived, and carries the images of the rows
 * the statement wrote (none where its key was used before). `nothing`: the database said the statement failed, so it
 * rolled it back; `refusal` is why, where the act can go on from it. `reread`: neither, so the statement may have
 * landed, and only its answer named what it changed.
 */
export type Heard<A, R> =
	| { readonly hears: 'rows'; readonly answer: A }
	| { readonly hears: 'nothing'; readonly refusal: R | undefined }
	| { readonly hears: 'reread' };

/**
 * What the hub hears of a statement whose call ended with its `answer`, with the database's own word that it failed
 * (`rolledBack`; `refusal` where that word decides an outcome), or with neither.
 */
export const heard = <A, R>(call: {
	readonly answer: A | undefined;
	readonly rolledBack: boolean;
	readonly refusal: R | undefined;
}): Heard<A, R> =>
	call.answer !== undefined
		? { hears: 'rows', answer: call.answer }
		: call.rolledBack || call.refusal !== undefined
			? { hears: 'nothing', refusal: call.refusal }
			: { hears: 'reread' };
