// Sub-agents. Each is a child conversation run detached under the delegating turn's `as`, never wider: that turn goes on
// (or ends), and the child's report arrives in its conversation as a message.
import { Effect, FiberSet, Option, PubSub, Schema } from 'effect';
import { sql } from '../db/sql.ts';
import { given } from './json.ts';
import { AGENT_LIMITS } from './limits.ts';
import { clip } from './schema.ts';
import type { ToolContext } from './tools/types.ts';
import { transcriptRow } from './transcript-row.ts';
import type { Attended, Served } from './turn-state.ts';

export const delegation = (
	{ agent, id }: Attended,
	{ conv, sender }: Served
): ToolContext['subagent'] => {
	const { config, store, queue, detached, reports, kick, drain, stop } = agent;
	/** `work` on a task of this conversation's own; any other task answers why not. */
	const own = <A, E>(task: string, work: Effect.Effect<A, E>) =>
		Effect.gen(function* () {
			if (yield* store.ownChild(id, task)) return yield* work;
			return { error: `Task ${task} is not a child of the current session` };
		});
	const tell = (task: string, prompt: string) =>
		queue.post({ conversation: task, as: sender, text: prompt, author: 'delegating agent' });

	return {
		// `task` names one of this conversation's to send it `prompt`, which a running turn takes at its next step
		task: Effect.fn('Agents.task')(function* ({ description, prompt, agent: kind, task }) {
			if (task !== undefined)
				return yield* own(
					task,
					Effect.gen(function* () {
						const { status } = yield* store.conversation(task);
						yield* tell(task, prompt);
						yield* FiberSet.run(detached, kick(task));
						return { id: task, running: status === 'running' };
					})
				);
			// each child is a full agent loop in this host: cap the fan-out, not only the token spend
			if ((yield* store.runningChildren(id)) >= AGENT_LIMITS.subagents)
				return {
					error: `At most ${AGENT_LIMITS.subagents} tasks run at once; wait for one to finish first.`
				};
			const child = yield* store.start({
				parent: id,
				owner: conv.owner,
				// general: one like this agent, so an envoy's sub-agent is that envoy
				envoy: kind === 'general' ? conv.envoy : kind,
				model: conv.model,
				title: description.slice(0, 80)
			}); // no instance: nothing it says is sent
			yield* tell(child, prompt);
			yield* FiberSet.run(
				detached,
				drain(child).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore)
			);
			return { id: child, running: false };
		}),
		// what it did so far: its status, last messages, tool calls, the records it wrote (with the fields) and its source diffs
		read: (task) =>
			own(
				task,
				Effect.gen(function* () {
					const status = (yield* store.children(id)).find(
						({ task_id }) => task_id === task
					)?.status;
					const rows = (yield* store.transcript(task)).flatMap(
						(row) => transcriptRow(row, true, false) ?? []
					);
					const tools = rows.flatMap(({ tool }) => tool ?? []),
						worked = tools.filter(({ failed }) => !failed);
					return {
						...given({ status }),
						messages: rows
							.filter(({ role, text }) => (role === 'user' || role === 'assistant') && !!text)
							.slice(-10)
							.map(({ role, text, asked }) => ({ role, text, ...(asked ? { asked: true } : {}) })),
						steps: tools.slice(-30).map(({ name, running, failed, args, result }) => ({
							tool: name,
							...(running ? { running: true } : {}),
							...(failed ? { failed: true } : {}),
							...(args === undefined ? {} : { input: clip(args, 200) }),
							...(result === undefined ? {} : { result: clip(result, 200) })
						})),
						records: rows.flatMap(({ receipts }) => receipts ?? []),
						writes: worked
							.flatMap(({ trace }) => trace ?? [])
							.flatMap(({ tool, ok, args, summary }) =>
								tool === 'act' && ok ? [given({ args, summary })] : []
							)
							.slice(-50),
						source: worked
							.flatMap(({ changes }) => changes ?? [])
							.slice(-20)
							.map(({ path, diff }) => ({ path, diff: clip(diff, 2000) })),
						files: rows.flatMap(({ role, files }) => (role === 'tool' ? (files ?? []) : []))
					};
				})
			),
		list: () => store.children(id),
		owns: (task) => store.ownChild(id, task),
		stop: (task) => own(task, Effect.as(stop(task), { stopped: true })),
		running: () => store.runningChildren(id),
		// a report waiting in this conversation (it is claimed at the next step), or none at the bound
		report: (ms) =>
			Effect.gen(function* () {
				const arrivals = yield* PubSub.subscribe(reports);
				const waiting = yield* config.engine.db.value(
					Schema.Boolean,
					sql(
						`SELECT EXISTS (SELECT 1 FROM sys_message WHERE conversation = $1 AND state = 'queued' AND meta->>'tag' = 'report')`,
						id
					)
				);
				if (waiting) return true;
				const arrived = yield* PubSub.take(arrivals).pipe(
					Effect.repeat({ until: (parent) => parent === id }),
					Effect.timeoutOption(ms)
				);
				return Option.isSome(arrived);
			}).pipe(Effect.scoped)
	};
};
