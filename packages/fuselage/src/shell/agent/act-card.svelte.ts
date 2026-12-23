import type { FormState } from '@norbital-ai/ui';
import { equal_json } from '@norbital-ai/store/kind';
import { Effect } from 'effect';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import type { Json } from '../../decl/values.ts';
import type { ActEdits } from '../../protocol/schema.ts';

/** A write Norbius proposes and the record's form the person reads and corrects it in. */
type Shown = { readonly form: FormState; readonly rows: Json };

/** What approving a card sends: the rows that differ from the proposal, or none while a form has a problem to fix. */
export type Reviewed =
	| { readonly status: 'ready'; readonly edits: ActEdits | undefined }
	| { readonly status: 'invalid' };

/** The writes of one held call as its card shows them: which are open, and the record forms opened so far. */
export class ActCard {
	readonly opened = new SvelteSet<string>();
	view = $state<'structured' | 'json'>('structured');
	readonly #shown = new SvelteMap<string, Shown>();

	form(callable: string): FormState | undefined {
		return this.#shown.get(callable)?.form;
	}
	show(callable: string, rows: Json, form: FormState): void {
		this.#shown.set(callable, { form, rows });
	}
	/** A form that broke: its write is approved as it was proposed. */
	drop(callable: string): void {
		this.#shown.delete(callable);
	}
	/** Reads every open form as the person leaves it; one with a problem is brought back in sight. */
	review(): Effect.Effect<Reviewed> {
		return Effect.gen({ self: this }, function* () {
			const edits: Record<string, readonly [{ readonly [field: string]: Json }]> = {},
				invalid: string[] = [];
			for (const [callable, { form, rows }] of this.#shown) {
				const row = yield* form.propose();
				if (row === null) invalid.push(callable);
				else if (!equal_json([row], rows)) edits[callable] = [row];
			}
			if (invalid.length > 0) {
				this.view = 'structured';
				for (const callable of invalid) this.opened.add(callable);
				return { status: 'invalid' };
			}
			return {
				status: 'ready',
				edits: Object.keys(edits).length === 0 ? undefined : edits
			};
		});
	}
}
