// Pure zero-dependency idempotency gate kernel (`sql.ts` and `idempotency.verify.tla.ts`): when a used key takes a new
// effect, what it answers when it does not, and what a statement that rolled back leaves under it. The first two are
// decided inside the one write statement, where `caseSql` writes these answers.

/** How long a key keeps its answer, from the issue of the request that used it. */
export const KEY_LIFE_MS = 24 * 3_600_000;

/** Whether a used key opens its gate again: `lapsed`, past its life; `owed`, an audit receipt of its use still open. */
export const reopens = (key: ReadonlySet<'lapsed' | 'owed'>): boolean =>
	key.has('lapsed') && !key.has('owed');

/**
 * What a key whose gate stayed shut answers, from the use its statement can see. A use that would have opened the gate
 * (`reopens`) is not the one that shut it: another statement took the key meanwhile, and only a fresh read sees that
 * one's answer (`ask_again`), as when the statement sees no use at all.
 */
export const storedAnswer = (
	use: ReadonlySet<'reopens' | 'same_request'>
): 'stored' | 'key_reuse' | 'ask_again' => {
	if (use.has('reopens')) return 'ask_again';
	return use.has('same_request') ? 'stored' : 'key_reuse';
};

/**
 * Why a write statement rolled back: `conflict`, a record moved on; `moved`, a row it had read did, or two transactions
 * crossed; `rate_limited`; `refused`, for good.
 */
export type Rollback = 'conflict' | 'moved' | 'rate_limited' | 'refused';
/**
 * Whether its outcome is recorded as the key's answer, and whether the act is planned once more first. Only a refusal is
 * recorded: whatever may pass later leaves the key unused.
 */
export const afterRollback = (
	why: Rollback
): { readonly record: boolean; readonly replay: boolean } => ({
	record: why === 'refused',
	replay: why === 'moved'
});
