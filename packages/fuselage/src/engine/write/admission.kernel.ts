// Pure zero-dependency write admission (`admit.ts` and `admission.verify.tla.ts`): what every change of an act must be
// granted before it reaches the statement. A change is weighed once, as what it resolves to (an upsert known to create
// or to update), a nested row with its root: its verb and fields by the root's arms, the row it changes by the writer's
// scopes or by the parent that names it, the records it links by the writer's reads, and a state move by `moves`.
import { admitStateMove, type StateMoveGrants } from '../access/authority.kernel.ts';

export type Op = 'create' | 'update' | 'delete' | 'upsert';
export type Judged = 'create' | 'update' | 'delete';
/** What an arm must name: a write path, or one field of it; `row`: the act row that asks. */
export type Need = { readonly path: string; readonly field?: string; readonly row?: number };

/** The verb a change is judged by: an upsert of a stored row updates it, any other upsert creates. */
export const judgedAs = (op: Op, stored: boolean): Judged =>
	op === 'upsert' ? (stored ? 'update' : 'create') : op;

/** One change of an act, as admission weighs it. */
export type Weighed = {
	readonly op: Op;
	/** Its act row (`path[0]`): the changes of one row are admitted together, by the arms of its root's verb. */
	readonly row: string | number | null;
	/** Reached through a relation of its parent: the root's arms name its path, and no scope of its own is asked. */
	readonly nested: boolean;
	/**
	 * A child the act takes into its parent (a `link`): until then it is no row of that parent's, so the writer's own
	 * read of it is asked, as of a root's.
	 */
	readonly taken: boolean;
	/** Its write path from the act's model (`orders.lines`). */
	readonly path: string;
	/** The fields it changes, its relations and its parent's key apart. */
	readonly fields: readonly string[];
	/**
	 * The stored row it names; absent: there is none. `readable`: the writer's read scope admits it; `reachable`: the
	 * scope of a policy granting the verb does; `held`: the parent that names it holds it, or may take it (true where
	 * none names it).
	 */
	readonly stored?: {
		readonly readable: boolean;
		readonly reachable: boolean;
		readonly held: boolean;
	};
	/** The first record it links that the writer does not read: the field that links it, and its model. */
	readonly unread?: { readonly field: string; readonly to: string };
	/** The state its values set, from the stored one. */
	readonly move?: { readonly field: string; readonly from: string; readonly to: string };
};

/** Why an act is not admitted: the change that fails with what fails of it, or what no arm of its verb names. */
export type Unadmitted<C extends Weighed> =
	| { readonly why: 'missing' | 'scope' | 'elsewhere'; readonly change: C }
	| { readonly why: 'link'; readonly change: C; readonly unread: NonNullable<Weighed['unread']> }
	| { readonly why: 'move'; readonly change: C; readonly move: NonNullable<Weighed['move']> }
	| { readonly why: 'verb' | 'split'; readonly verb: Judged; readonly need: Need | undefined }
	| { readonly why: 'outside'; readonly verb: Judged; readonly need: Need };

type Columns = { readonly columns: Readonly<Record<string, readonly string[]>> };
const covers = (arm: Columns, need: Need): boolean =>
	need.field === undefined
		? Object.hasOwn(arm.columns, need.path)
		: (arm.columns[need.path]?.includes(need.field) ?? false);

/**
 * What the arms of each resolved verb must name: a row's changes ask it of the arms of its root's verb, a child its
 * path and every change its fields.
 */
export function needsOf(changes: readonly Weighed[]): Map<Judged, Need[]> {
	const verbs = new Map<Weighed['row'], Judged>();
	for (const change of changes)
		if (!change.nested) verbs.set(change.row, judgedAs(change.op, change.stored !== undefined));
	const needs = new Map<Judged, Need[]>();
	for (const change of changes) {
		const verb = verbs.get(change.row) ?? judgedAs(change.op, change.stored !== undefined);
		const list = needs.get(verb) ?? [];
		needs.set(verb, list);
		const need: Need = {
			path: change.path,
			...(typeof change.row === 'number' ? { row: change.row } : {})
		};
		if (change.nested) list.push(need);
		for (const field of change.fields) list.push({ ...need, field });
	}
	return needs;
}

/**
 * The one admission of an act. First every change, in order, by its row: the stored row it changes exists, within the
 * writer's reach (a root) and its parent's hold (a child that parent names; one a link takes in is read by the writer
 * and free to be taken); the records it links are read; a root that updates moves its state only by `moves`. Then every verb: one arm names all its rows write (`needsOf`). It answers
 * the arms admitting each verb's whole batch, whose `where` and `verdict` judge the rows next; an administrator holds
 * every grant and answers none.
 */
export function admitAct<C extends Weighed, W extends Columns, D>(act: {
	readonly admin: boolean;
	/** The state moves granted on the act's model. */
	readonly moves: StateMoveGrants | undefined;
	/** The writer's arms on the act's model, by verb. */
	readonly arms: {
		readonly create: readonly W[];
		readonly update: readonly W[];
		readonly delete: readonly D[];
	};
	readonly changes: readonly C[];
}):
	| { readonly refused: Unadmitted<C> }
	| {
			readonly admitted:
				| {
						readonly create?: readonly W[];
						readonly update?: readonly W[];
						readonly delete?: readonly D[];
				  }
				| undefined;
	  } {
	for (const change of act.changes) {
		const verb = judgedAs(change.op, change.stored !== undefined);
		if (verb !== 'create') {
			const stored = change.stored;
			if (stored === undefined || ((!change.nested || change.taken) && !stored.readable))
				return { refused: { why: 'missing', change } };
			if (!change.nested && act.arms[verb].length > 0 && !stored.reachable)
				return { refused: { why: 'scope', change } };
			if (!stored.held) return { refused: { why: 'elsewhere', change } };
		}
		if (change.unread !== undefined)
			return { refused: { why: 'link', change, unread: change.unread } };
		const move = change.move;
		if (
			!change.nested &&
			verb === 'update' &&
			move !== undefined &&
			!admitStateMove(act.moves, move.field, move.from, move.to, act.admin)
		)
			return { refused: { why: 'move', change, move } };
	}
	if (act.admin) return { admitted: undefined };
	const needs = needsOf(act.changes);
	let create: readonly W[] | undefined, update: readonly W[] | undefined;
	for (const [verb, list] of needs) {
		if (verb === 'delete') {
			if (act.arms.delete.length === 0) return { refused: { why: 'verb', verb, need: list[0] } };
			continue;
		}
		const arms = act.arms[verb];
		const first = arms[0];
		if (first === undefined) return { refused: { why: 'verb', verb, need: list[0] } };
		const outside = list.find((need) => !arms.some((arm) => covers(arm, need)));
		if (outside !== undefined) return { refused: { why: 'outside', verb, need: outside } };
		const admitting = arms.filter((arm) => list.every((need) => covers(arm, need)));
		if (admitting.length === 0)
			return {
				refused: { why: 'split', verb, need: list.find((need) => !covers(first, need)) }
			};
		if (verb === 'create') create = admitting;
		else update = admitting;
	}
	return {
		admitted: {
			...(create === undefined ? {} : { create }),
			...(update === undefined ? {} : { update }),
			...(needs.has('delete') ? { delete: act.arms.delete } : {})
		}
	};
}
