import { observe } from '@norbital-ai/ui/effect';
import { Effect, Stream } from 'effect';
import type { RunView } from '../../engine/runs/rows.ts';
import { RunsReadAnswer } from '../api-types.ts';
import type { AgentProps } from './props.ts';

/** One automation run as last read; `failed` once its read has. */
type RunSlot = { readonly view: RunView | undefined; readonly failed: boolean };

/** The runs a conversation started (`ids`, space-separated, so a patch that starts none reads nothing again), live as the command center shows them. */
export const background_runs = (props: AgentProps, ids: () => string) =>
	observe(() => {
		if (ids() === '') return null;
		const reads = ids()
			.split(' ')
			.map((id) =>
				props.fuselage.observe({ read: { m: 'runs', a: [{ id, limit: 1 }] } }, RunsReadAnswer).pipe(
					Stream.map(({ rows }) => ({ id, failed: false, view: rows[0] })),
					Stream.catch((cause) =>
						Stream.fromEffect(
							Effect.logWarning(`Failed to observe run ${id}`, cause).pipe(
								Effect.as({ id, failed: true, view: undefined })
							)
						)
					)
				)
			);
		return Stream.mergeAll(reads, { concurrency: 'unbounded' }).pipe(
			Stream.scan(
				() => new Map<string, RunSlot>(),
				(held, { id, failed, view }) =>
					new Map(held).set(id, { failed, view: failed ? held.get(id)?.view : view })
			)
		);
	});
