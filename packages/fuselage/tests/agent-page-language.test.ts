// The language a page shows, from the shell that sends a message to the row its turn answers: a fact beside the words,
// and none where no page says it.
import { expect, it } from '@effect/vitest';
import { Effect, Layer, Result, Schema } from 'effect';
import { compile_authority } from '../src/engine/access/authority.ts';
import { agentCallables } from '../src/engine/agent/callables.ts';
import { personMessage } from '../src/engine/agent/queue.ts';
import { Message, type MessageRow } from '../src/engine/agent/schema.ts';
import { SmartThrottle } from '../src/engine/agent/throttle.ts';
import { Audit } from '../src/engine/audit.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { Agents, Manifest, Turns, Wake } from '../src/engine/services.ts';
import { shell_api } from '../src/shell/runtime.ts';
import { required } from './support/required.ts';

const MEMBER = 'u1';
const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {},
		relationships: {},
		exposures: {},
		integrations: {},
		policies: {},
		automations: {},
		apps: {},
		custom_fields: {},
		agent: { internal: 'This workspace runs a shop.', skills: {} }
	})
);
const CONVERSATION = {
	id: 'c1',
	title: null,
	owner: MEMBER,
	envoy: null,
	integration: null,
	thread: null,
	kind: null,
	parent: null,
	status: 'idle',
	model: 'default',
	plan: null
};
const decodeAct = Schema.decodeUnknownSync(
	Schema.Struct({ callable: Schema.String, input: Schema.Json })
);

/** The row the engine queues of what a page in `locale` sends. */
const posted = Effect.fnUntraced(function* (locale: string | undefined) {
	const rows: MessageRow[] = [];
	const answer = () => Effect.succeed([{ rows: [CONVERSATION], affected: 1 }]);
	const services = Layer.mergeAll(
		Layer.succeed(Manifest, manifest),
		Layer.succeed(
			TenantDb,
			TenantDb.typed({
				read: answer,
				write: () => Effect.die('a post writes through the queue'),
				transaction: () => Effect.die('a post writes through the queue')
			})
		),
		Layer.mock(Turns, { release: () => Effect.void }),
		Layer.mock(SmartThrottle, {
			inApp: () => Effect.succeed(false),
			handlers: { 'agent.triage': () => Effect.succeed({ pending: 0 }) }
		}),
		Layer.mock(Audit, { mode: 'disabled' }),
		Layer.mock(Wake, {}),
		Layer.mock(Agents, {
			attachments: () => Effect.succeed([]),
			kick: () => Effect.void,
			post: (message) =>
				Effect.sync(() => {
					const row = Schema.decodeUnknownSync(Message)({
						id: 'm1',
						seq: 1,
						meta: null,
						supersedes: null,
						turn: null,
						...personMessage(message, 'queued'),
						mode: null
					});
					rows.push(row);
					return row;
				})
		})
	);
	const table = yield* agentCallables(() => Effect.void).pipe(Effect.provide(services));
	const authority = yield* compile_authority(
		manifest,
		{
			actor: {
				kind: 'member',
				id: MEMBER,
				admin: false,
				email: 'person@example.com',
				phone: null,
				external: false,
				teams: [],
				team_path: [],
				party: null
			},
			policies: [],
			admin: false
		},
		'member'
	);
	const host: typeof fetch = async (input, init) => {
		const { callable, input: given } = decodeAct(await new Request(input, init).json());
		const entry = required(table[callable]);
		const output = await Effect.runPromise(
			Effect.flatMap(Schema.decodeUnknownEffect(entry.input)(given), (decoded) =>
				entry.run(decoded, authority)
			)
		);
		return Response.json({ outcome: { kind: 'committed', output, records: [] }, v: 1 });
	};
	const api = shell_api(host, {
		base: 'https://workspace.test',
		...(locale === undefined ? {} : { locale: () => locale })
	});
	yield* api.agent.post('c1', 'How many orders are open?', true);
	return required(rows[0]);
});

it.effect('a message carries the language its page shows, beside its words', () =>
	Effect.gen(function* () {
		const shown = yield* posted('zh');
		expect(shown.content).toEqual({ text: 'How many orders are open?', locale: 'zh' });
		expect(shown.text).toBe('How many orders are open?');
		expect((yield* posted(undefined)).content).toEqual({ text: 'How many orders are open?' });
	})
);
