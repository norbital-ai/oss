// One record, live, with its permissions: what a record's shell shows and what a form on it may save.
import { watch } from '../behaviors/index.js';
import type { ReadError, ViewFuselage } from '../client/contract.js';
import type { Row } from '../model/types.js';
import { by_id, first_of } from '../read/request.js';
import { mapped, queryState, type ReadState } from '../read/state.js';
import type { RecordCapabilities } from './types.js';

/** A record to read and, beside the view output, the other outputs its caller holds. */
type Asked = { readonly of: string; readonly id: string; readonly outputs: readonly string[] };
export type RecordReading = {
	/** The output the row was read through (absent: the view output). */
	readonly output: string | undefined;
	readonly state: ReadState<Row | null>;
	/** The record's permissions: absent until they arrive, `null` when it may not be changed or read. */
	readonly permission: RecordCapabilities | null | undefined;
	/** Why its latest permissions could not be judged. */
	readonly permission_error: ReadError | undefined;
};
/**
 * The record `source()` names (call it while the component initializes). A row the view output misses opens in the
 * first other output the caller holds that has it (a broader policy's narrower output beside the member's own rows): one
 * output is read at a time, the next only once the one before answers that it has no such row; a failed read stops
 * there and shows its failure.
 */
export function record_reading(
	fuselage: () => ViewFuselage,
	source: () => Asked | null
): RecordReading {
	const asked = $derived(source());
	const outputs = $derived(asked === null ? [] : [undefined, ...asked.outputs]);
	// how many of these outputs answered that they have no such row
	let missed = $state.raw<{
		readonly outputs: readonly (string | undefined)[];
		readonly count: number;
	}>({
		outputs: [],
		count: 0
	});
	const tried = $derived(missed.outputs === outputs ? missed.count : 0);
	const reading = $derived.by(() => {
		if (asked === null || tried >= outputs.length) return null;
		const { of, id } = asked,
			output = outputs[tried],
			request = by_id(of, id, undefined, output),
			client = fuselage();
		const judged = client.permitted_query?.(request, true);
		const record = mapped(judged ?? client.query(request), (answer) => first_of(answer, of));
		return {
			output,
			record,
			permission: () => judged?.permissions.rows[of]?.[id],
			error: () => judged?.permissions.error
		};
	});
	watch(
		() => (reading === null ? null : queryState(reading.record)),
		(state) => {
			if (state?.kind === 'ready' && state.value === null && tried < outputs.length - 1)
				missed = { outputs, count: tried + 1 };
		}
	);
	return {
		get output() {
			return reading?.output;
		},
		get state() {
			return queryState(reading?.record ?? null);
		},
		get permission() {
			return reading?.permission();
		},
		get permission_error() {
			return reading?.error();
		}
	};
}
