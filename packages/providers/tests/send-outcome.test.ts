// What a send that brought no receipt tells the engine, across the driver ABI, for every provider that sends messages. A
// `SendRefused` proves that the platform holds nothing of the message, so the engine sends it again; anything else may have
// arrived, and is never repeated.
import { describe, expect, it } from '@effect/vitest';
import { Effect, FiberSet } from 'effect';
import type { DriverOpen } from '@norbital-ai/host-api';
import type { Json } from 'effect/Schema';
import { to_drivers, type ProviderDef } from '../src/abi.ts';
import { chatProvider } from '../src/chat/adapter.ts';
import { kapso } from '../src/chat/kapso/index.ts';
import { wecom } from '../src/chat/wecom/index.ts';
import { weixin } from '../src/chat/weixin/index.ts';
import { whatsappCloud } from '../src/chat/whatsapp-cloud/index.ts';
import { discord } from '../src/discord/index.ts';
import { mailbox } from '../src/imap-smtp/index.ts';
import { slack } from '../src/slack/index.ts';
import { telegram } from '../src/telegram/index.ts';
import { twilioWhatsapp } from '../src/twilio/whatsapp.ts';
import { wechat } from '../src/wechat/index.ts';
import { fake } from './baileys-fake.ts';
import { fakeFetch, file, HOOK, json, loopback_tcp, REDIRECT, required, type Call } from './kit.ts';
import { fakeSmtp } from './mail-servers.ts';

type Answer = Response | 'dropped';
type Platform = {
	readonly name: string;
	readonly provider: ProviderDef;
	readonly credential: Json;
	/** Whether a call carries a part of the message; any other belongs to the connection. */
	readonly part: (call: Call) => boolean;
	readonly setup?: (call: Call) => Response | Promise<Response>;
	readonly taken: () => Response;
	/** The platform's own ways to say "too many calls". */
	readonly limited: readonly (() => Response)[];
	/** A message that leaves as more than one part, where the platform has such. */
	readonly parts?: { readonly text?: string; readonly files?: readonly ReturnType<typeof file>[] };
};
const idle = () => new Promise<Response>(() => {});
const html = () => new Response('<h1>Too many requests</h1>', { status: 429 });
const pdf = { files: [file('report.pdf', 'application/pdf', '%PDF r')] };
const wx = { appId: 'wx0123456789abcdef', appSecret: 's', token: 'tok123' };

const PLATFORMS: readonly Platform[] = [
	{
		name: 'Telegram',
		provider: telegram(),
		credential: { token: '123:abc' },
		part: ({ url }) => /\/send(Message|Document)$/.test(url),
		setup: ({ url }) =>
			json({ ok: true, result: url.endsWith('/getMe') ? { id: 1, username: 'desk_bot' } : true }),
		taken: () => json({ ok: true, result: { message_id: 9 } }),
		limited: [
			() =>
				json({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 3' }, 429),
			html
		],
		parts: pdf
	},
	{
		name: 'Slack',
		provider: slack(),
		credential: { botToken: 'xoxb-good', signingSecret: 'a'.repeat(32) },
		part: ({ url }) => /\/(chat\.postMessage|files\.\w+)$/.test(url),
		taken: () => json({ ok: true, channel: 'C1', ts: '1790000001.000200' }),
		limited: [
			() => json({ ok: false, error: 'ratelimited' }, 429),
			() => json({ ok: false, error: 'ratelimited' }),
			html
		],
		parts: pdf
	},
	{
		name: 'Discord',
		provider: discord({
			socket: () => ({ send: () => {}, close: () => {}, addEventListener: () => {} })
		}),
		credential: { botToken: 'good', botId: '100', botName: 'crewbot' },
		part: ({ url }) => url.endsWith('/messages'),
		taken: () => json({ id: 'm-out' }),
		limited: [() => json({ message: 'You are being rate limited.', retry_after: 1.3 }, 429), html]
	},
	{
		name: 'WhatsApp via Twilio',
		provider: twilioWhatsapp(),
		credential: {
			accountSid: `AC${'1'.repeat(32)}`,
			authToken: 'f'.repeat(32),
			from: '+6580000000'
		},
		part: ({ url }) => url.endsWith('/Messages.json'),
		setup: () => json({ friendly_name: 'Acme' }),
		taken: () => json({ sid: 'SM1' }, 201),
		limited: [() => json({ code: 20429, message: 'Too Many Requests' }, 429)],
		parts: pdf
	},
	{
		name: 'WhatsApp Business Cloud',
		provider: chatProvider(whatsappCloud),
		credential: { accessToken: 't', appSecret: 's', verifyToken: 'v', phoneNumberId: '100' },
		part: ({ url }) => url.endsWith('/100/messages'),
		taken: () => json({ messages: [{ id: 'wamid.1' }] }),
		// by its HTTP status, then by each code Meta documents for a limit
		limited: [
			() => json({ error: { message: 'slow down' } }, 429),
			...[4, 80007, 130429, 131056].map(
				(code) => () => json({ error: { message: 'rate limit hit', code } }, 400)
			)
		],
		parts: { text: 'a'.repeat(4097) }
	},
	{
		name: 'WhatsApp via Kapso',
		provider: chatProvider(kapso),
		credential: { apiKey: 'k', phoneNumberId: '1001', webhookSecret: 's' },
		part: ({ url }) => url.endsWith('/1001/messages'),
		setup: () => json({ data: [] }),
		taken: () => json({ messages: [{ id: 'wamid.1' }] }),
		limited: [() => new Response('limited', { status: 429, headers: { 'retry-after': '3' } })]
	},
	{
		name: 'WeChat',
		provider: wechat(),
		credential: { ...wx, encodingAesKey: 'a'.repeat(43) },
		part: ({ url }) => url.includes('/message/custom/send'),
		setup: () => json({ access_token: 'AT', expires_in: 7200 }),
		taken: () => json({ errcode: 0 }),
		limited: [
			() => json({ errcode: 45009, errmsg: 'reach max api daily quota limit' }),
			() => json({ errcode: 45047, errmsg: 'out of response count limit' }),
			html
		],
		parts: pdf
	},
	{
		name: 'WeCom',
		provider: chatProvider(wecom),
		credential: {
			corpId: 'corp1',
			corpSecret: 's',
			agentId: '1000002',
			token: 'callback',
			encodingAESKey: Buffer.alloc(32, 7).toString('base64').slice(0, 43)
		},
		part: ({ url }) => url.includes('/cgi-bin/message/send'),
		setup: () => json({ errcode: 0, access_token: 'AT', expires_in: 7200 }),
		taken: () => json({ errcode: 0, msgid: 'out1' }),
		// a limit, or a token gone stale: the next call fetches one
		limited: [45009, 45033, 40014, 42001].map((errcode) => () => json({ errcode, errmsg: 'no' }))
	},
	{
		name: 'Weixin',
		provider: chatProvider(weixin),
		credential: { accountId: 'bot@im', token: 't' },
		part: ({ url }) => url.endsWith('/sendmessage'),
		setup: ({ body }) =>
			JSON.parse(body).get_updates_buf === '' ? json({ ret: 0, get_updates_buf: 'c1' }) : idle(),
		taken: () => json({ ret: 0 }),
		limited: [() => json({ errmsg: 'slow down' }, 429)]
	}
];

/** `provider`'s link as the engine opens it, its platform answering each part of a message with the next of `answers`. */
const opened = Effect.fn('SendOutcome.opened')(function* (
	provider: ProviderDef,
	stored: Readonly<Record<string, Json>>,
	platform?: Platform,
	answers: Answer[] = []
) {
	const run = yield* FiberSet.makeRuntimePromise<never>();
	const api = fakeFetch([
		(call) => {
			if (platform === undefined || !platform.part(call))
				return platform?.setup?.(call) ?? json({});
			const answer = required(answers.shift());
			if (answer === 'dropped') throw new Error('the connection was closed');
			return answer;
		}
	]);
	const open: DriverOpen = {
		instance: 'desk',
		definition: { description: 'Desk', driver: provider.driver },
		syncs: [],
		configuration: {},
		personal: false,
		webhook_url: HOOK,
		redirect_url: REDIRECT,
		state: async () => `${crypto.randomUUID()}.desk`,
		signal: new AbortController().signal,
		fetch: api,
		tcp: loopback_tcp,
		oauth_client: async () => undefined,
		credentials: { load: async () => new Map(Object.entries(stored)), write: async () => {} },
		emit: async () => {},
		status: async () => {},
		pairing: () => {}
	};
	const [driver] = yield* to_drivers([provider], run);
	const link = yield* Effect.acquireRelease(
		Effect.promise(() => required(driver).open(open)),
		(link) => Effect.promise(() => link.close())
	);
	return {
		answers,
		/** The send's failure. */
		failed: (message: Json, files?: Platform['parts']) =>
			Effect.promise(() =>
				required(link.send)(message, new AbortController().signal, files?.files).then(
					() => expect.unreachable('the send brought a receipt'),
					(error: unknown) => error
				)
			)
	};
});
const message = { id: 'm1', to: '6591111111', text: 'hi' };
/** The engine reads it by name: not taken, and worth sending again. */
const REFUSED_FOR_NOW = { name: 'SendRefused', permanent: false };

describe.each(PLATFORMS)('a send through $name', (platform) => {
	const send = (answers: Answer[], parts?: Platform['parts']) =>
		Effect.gen(function* () {
			const link = yield* opened(
				platform.provider,
				{ credential: platform.credential },
				platform,
				answers
			);
			const failure = yield* link.failed(
				{ ...message, ...(parts?.text === undefined ? {} : { text: parts.text }) },
				parts
			);
			expect(link.answers).toEqual([]);
			return failure;
		});

	it.live('that meets the platform’s limit was not taken, so it is refused for now', () =>
		Effect.forEach(platform.limited, (limited) =>
			Effect.map(send([limited()]), (failure) => expect(failure).toMatchObject(REFUSED_FOR_NOW))
		)
	);
	it.live('that fails on the platform or loses its answer may have been taken', () =>
		Effect.forEach([json({}, 503), 'dropped'] as const, (answer) =>
			Effect.map(send([answer]), (failure) =>
				expect(failure).not.toMatchObject({ name: 'SendRefused' })
			)
		)
	);
	it.live.skipIf(platform.parts === undefined)(
		'whose first part was taken is never sent again for a limit on the next',
		() =>
			Effect.forEach(platform.limited, (limited) =>
				Effect.map(send([platform.taken(), limited()], platform.parts), (failure) =>
					expect(failure).not.toMatchObject({ name: 'SendRefused' })
				)
			)
	);
});

describe('a send that asked nobody', () => {
	const imap = required(mailbox({ plain: true }).find(({ id }) => id === 'imap'));
	it.live.each([
		{ name: 'a chat platform', provider: telegram() },
		{ name: 'Discord', provider: discord() },
		{ name: 'WhatsApp (Baileys)', provider: fake().provider },
		{ name: 'a mailbox', provider: imap }
	])('is refused for now: $name is not connected', ({ provider }) =>
		Effect.gen(function* () {
			const link = yield* opened(provider, {});
			expect(yield* link.failed(message)).toMatchObject(REFUSED_FOR_NOW);
		})
	);
	it.live('is refused for now: the mail server turned the sign-in away before the message', () =>
		Effect.gen(function* () {
			const smtp = yield* Effect.acquireRelease(
				Effect.promise(() => fakeSmtp({ accept: () => false })),
				(server) => Effect.promise(() => server.close())
			);
			const server = { host: '127.0.0.1', port: smtp.port };
			const link = yield* opened(imap, {
				credential: {
					method: 'password',
					address: 'desk@acme.test',
					user: 'desk@acme.test',
					password: 'changed',
					fromName: null,
					folder: 'INBOX',
					tracking: false,
					quietHours: 24,
					imap: server,
					smtp: server,
					pixelKey: 'k'
				}
			});
			expect(
				yield* link.failed({ id: 'm1', to: ['ana@else.test'], subject: 'Quote', text: 'hi' })
			).toMatchObject(REFUSED_FOR_NOW);
			expect(smtp.sent).toEqual([]);
		})
	);
});
