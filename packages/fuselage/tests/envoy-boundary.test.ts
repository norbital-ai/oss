import { expect } from '@effect/vitest';
import { Effect } from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { AgentDrains } from '../src/engine/agent/index.ts';
import { RateLimits } from '../src/engine/access/limits.ts';
import { envoys, type EnvoysConfig } from '../src/engine/envoys/index.ts';
import { Conversations, Live } from '../src/engine/services.ts';
import { manifest } from './catalogue-fixture.ts';
import { layer } from '../../fuselage-cli/src/test/effect.ts';

const configuration = Effect.gen(function* () {
	const t = yield* TestWorkspace;
	return {
		engine: { manifest: t.manifest, db: t.db, live: yield* Live },
		conversations: yield* Conversations,
		agents: yield* AgentDrains,
		limits: yield* RateLimits,
		deliver: Effect.void,
		announce: () => Effect.void
	} satisfies EnvoysConfig;
});

layer(TestWorkspace.layer({ manifest }))('envoy native boundaries', (it) => {
	it.effect(
		'shipping distinguishes an absent channel from a missing result or malformed last-message envelope',
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const configured = yield* configuration;
					const cfg = {
						...configured,
						agents: { drain: () => Effect.succeed({ ran: false, reply: null }) }
					} satisfies EnvoysConfig;
					const absent = yield* envoys({
						...cfg,
						engine: {
							...cfg.engine,
							db: { ...cfg.engine.db, read: () => Effect.succeed([{ rows: [], affected: 0 }]) }
						}
					});
					expect(yield* absent.drain('missing')).toEqual({ ran: false, sent: 0 });
					const missing = yield* envoys({
						...cfg,
						engine: { ...cfg.engine, db: { ...cfg.engine.db, read: () => Effect.succeed([]) } }
					});
					expect(yield* Effect.result(missing.drain('channel'))).toMatchObject({
						_tag: 'Failure',
						failure: { _tag: 'FuselageError', code: 'corrupt' }
					});
					const malformed = yield* envoys({
						...cfg,
						engine: {
							...cfg.engine,
							db: {
								...cfg.engine.db,
								read: () =>
									Effect.succeed([
										{
											rows: [
												{
													integration: 'desk',
													thread: 'channel',
													definition: 'whatsapp',
													last: 'a message'
												}
											],
											affected: 0
										}
									])
							}
						}
					});
					expect(yield* Effect.result(malformed.drain('channel'))).toMatchObject({
						_tag: 'Failure',
						failure: { _tag: 'FuselageError', code: 'corrupt' }
					});
				})
			)
	);
});
