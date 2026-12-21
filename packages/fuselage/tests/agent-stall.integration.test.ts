import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Stream } from 'effect';
import { FacilityFailure, type AiEvent } from '@norbital-ai/host-api';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { agents } from '../src/engine/agent/index.ts';
import { Ai, Files, Images } from '../src/engine/ports.ts';
import { bindingsAt } from '../src/engine/query/reader.ts';
import { Approvals, Automations, Callables, Live, Reads, Wake } from '../src/engine/services.ts';
import { manifest } from './catalogue-fixture.ts';

const agent_manifest = { ...manifest, agent: { ...manifest.agent, internal: 'Staff brief.' } };
const NOW = '2026-09-25T10:00:00.000Z';
const thinking: AiEvent = { _tag: 'Progress', reasoning: 'Working out the update.' };

it.live('a turn whose provider stalls after it began answering asks again, and still answers', () =>
	Effect.scoped(
		Effect.gen(function* () {
			const context = yield* Layer.build(
				TestWorkspace.layer({ manifest: agent_manifest, now: NOW })
			);
			const t = Context.get(context, TestWorkspace);
			// a congested provider: the stream drops, then twice goes silent mid tool call, then answers
			const stalls = [
				new FacilityFailure({ kind: 'upstream', message: 'The operation was aborted' }),
				new FacilityFailure({
					kind: 'timeout',
					message: 'ai.stream did not answer within 20000 ms'
				}),
				new FacilityFailure({
					kind: 'timeout',
					message: 'ai.stream did not answer within 20000 ms'
				})
			];
			let calls = 0;
			const ai: Ai['Service'] = {
				...Context.get(context, Ai),
				models: ['default'],
				catalog: Effect.succeed({
					models: [{ id: 'default', label: 'Default' }],
					default: 'default'
				}),
				infer: () =>
					Stream.suspend(() => {
						const stall = stalls[calls++];
						return stall === undefined
							? Stream.succeed<AiEvent>({
									_tag: 'Response',
									response: {
										content: 'Filed it.',
										tool_calls: [],
										finish: 'stop',
										usage: { input: 1, output: 1 }
									}
								})
							: Stream.concat(Stream.succeed(thinking), Stream.fail(stall));
					})
			};
			const agent = yield* agents({
				engine: {
					manifest: t.manifest,
					db: t.db,
					live: Context.get(context, Live),
					calls: Context.get(context, Callables),
					automations: Context.get(context, Automations),
					read: Context.get(context, Reads).run,
					approvals: Context.get(context, Approvals),
					ai,
					announce: Context.get(context, Wake).at
				},
				ai,
				bindings: Effect.sync(() => bindingsAt(t.clock.now(), 'UTC')),
				announce: Context.get(context, Wake).at,
				media: { files: Context.get(context, Files), images: Context.get(context, Images) }
			}).pipe(Effect.provide(context));
			const authority = (yield* t.as(t.admin)).authority;
			if (authority.actor.kind !== 'member')
				throw new Error('The native administrator fixture is not a member.');
			const conversation = yield* agent.start({ owner: authority.actor.id });
			yield* agent.post({
				conversation,
				as: { member: authority.actor.id },
				text: 'File the site update.'
			});
			yield* agent.drain(conversation).pipe(Effect.provide(context));
			expect(calls).toBe(4);
			expect(
				(yield* agent.transcript(conversation).pipe(Effect.provide(context)))
					.filter((row) => row.role === 'assistant')
					.map((row) => row.text)
			).toEqual(['Filed it.']);
		})
	)
);
