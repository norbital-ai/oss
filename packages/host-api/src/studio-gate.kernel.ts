// Pure zero-dependency Foundry / Norbius Studio action-matrix kernel (`studio.ts` and `studio-gate.verify.tla.ts`).

/** The 5 active states of a Change plus terminal Discarded. */
export type StudioLifecycleState =
	'live' | 'editing' | 'committed' | 'verified' | 'merging' | 'discarded';
/** Actors operating on a Change across Foundry, Norbius, and Bulletin. */
export type StudioActorKind = 'admin' | 'member' | 'norbius' | 'bulletin_agent';
/** Normalized action verbs guarded by `canAct`. */
export type StudioAction =
	| 'edit'
	| 'commit'
	| 'diagnose'
	| 'test'
	| 'preview'
	| 'merge'
	| 'request_merge'
	| 'discard'
	| 'open'
	| 'rollback';
/**
 * Discriminated state projection evaluated by `isPreChecked` and `canAct`.
 * A committed change with all checks passing (`diag_passed: true`, `tests_passed: true`, `has_conflicts: false`)
 * is represented solely by `{ state: 'verified' }`.
 */
export type StudioChangeGateView =
	| { readonly state: 'live' }
	| { readonly state: 'editing'; readonly has_conflicts: boolean }
	| {
			readonly state: 'committed';
			readonly diag_passed: false;
			readonly tests_passed: boolean;
			readonly has_conflicts: boolean;
	  }
	| {
			readonly state: 'committed';
			readonly diag_passed: true;
			readonly tests_passed: false;
			readonly has_conflicts: boolean;
	  }
	| {
			readonly state: 'committed';
			readonly diag_passed: true;
			readonly tests_passed: true;
			readonly has_conflicts: true;
	  }
	| { readonly state: 'verified' }
	| { readonly state: 'merging' }
	| { readonly state: 'discarded' };

/**
 * Pure pre-check predicate: true iff the view is in the `verified` state
 * (clean committed head that passed diagnose and tests with zero conflicts).
 */
export const isPreChecked = (
	view: StudioChangeGateView
): view is Extract<StudioChangeGateView, { readonly state: 'verified' }> =>
	view.state === 'verified';

/**
 * Single authoritative action gate shared by Foundry UI, Norbius tools, and backend mutations.
 * Returns `{ allowed: true }` or `{ allowed: false; reason: string }`.
 */
export function canAct(
	actor: StudioActorKind,
	view: StudioChangeGateView,
	action: StudioAction
): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
	const ok = { allowed: true as const };
	const deny = (reason: string) => ({ allowed: false as const, reason });
	if (actor === 'member')
		return deny('Only workspace administrators or authorized agents may modify source.');
	if (view.state === 'discarded') return deny('This change has been discarded.');
	switch (action) {
		case 'edit':
			return view.state === 'merging'
				? deny('Wait for the active merge to finish before editing.')
				: ok;
		case 'commit':
			return view.state === 'editing' ? ok : deny('There are no uncommitted edits to commit.');
		case 'diagnose':
		case 'test':
			return view.state === 'merging'
				? deny('Checks cannot run while a merge is in progress.')
				: ok;
		case 'preview':
			return view.state === 'committed' ||
				view.state === 'verified' ||
				(actor === 'admin' && view.state === 'editing')
				? ok
				: deny('Preview a saved change before merging.');
		case 'merge':
			if (actor !== 'admin')
				return deny('Only a workspace administrator may merge directly into live.');
			return isPreChecked(view)
				? ok
				: deny(
						'Commit all working changes and pass diagnosis and verification with zero conflicts before merging.'
					);
		case 'request_merge':
			return isPreChecked(view)
				? ok
				: deny(
						'Commit all working changes and pass diagnosis and verification before requesting merge.'
					);
		case 'discard':
			if (actor !== 'admin') return deny('Only an administrator may discard a change.');
			return view.state === 'editing' || view.state === 'committed' || view.state === 'verified'
				? ok
				: deny('Only open, non-merging changes may be discarded.');
		case 'open':
			if (actor !== 'admin') return deny('Only an administrator may select a shared change.');
			return view.state === 'editing' || view.state === 'committed' || view.state === 'verified'
				? ok
				: deny('Select an open change in Foundry.');
		case 'rollback':
			if (actor !== 'admin') return deny('Only an administrator may roll back live.');
			return view.state === 'live'
				? ok
				: deny('Return to live before rolling back to an earlier release.');
	}
}
