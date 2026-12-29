// The real WhatsApp and Telegram providers against the running channel simulator: only the far end is pretend, so
// pairing, a raw inbound message's parsing and the provider's send all run as they do in production.
import { describe, expect, it } from '@effect/vitest';
import { Effect, Fiber, Schema } from 'effect';
import { simulatedProviders, startSimulator } from '../src/simulator/index.ts';
import { required, hookServer, host, until, type Host } from './kit.ts';

const simulator = Effect.acquireRelease(
	Effect.promise(() => startSimulator()),
	(running) => Effect.promise(running.close)
);
const provider = (url: string, id: string) => {
	const found = simulatedProviders(url).find((one) => one.id === id);
	if (found === undefined) throw new Error(`no ${id}`);
	return found;
};
const inbound = (url: string, body: object) =>
	Effect.promise(() =>
		fetch(`${url}/inbound`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body)
		})
	);
const connected = (h: Host) => until(() => h.status?.state === 'connected');
const accountOf = (h: Host) =>
	Schema.decodeUnknownSync(Schema.Struct({ account: Schema.String }))(h.status);

describe('the channel simulator', () => {
	it.live('streams the current phone view and pushes account changes', () =>
		Effect.gen(function* () {
			const running = yield* simulator;
			const reader = yield* Effect.acquireRelease(
				Effect.promise(async () => {
					const response = await fetch(`${running.url}/state?stream=1`);
					if (response.body === null) throw new Error('The simulator sent no stream.');
					expect(response.headers.get('content-type')).toBe('text/event-stream');
					return response.body.getReader();
				}),
				(reader) => Effect.promise(() => reader.cancel())
			);
			const next = Effect.promise(async () =>
				new TextDecoder().decode((await reader.read()).value)
			);
			expect(yield* next).toContain('"accounts":[]');
			const registered = yield* Effect.promise(() =>
				fetch(`${running.url}/bot123:simulated/setWebhook`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ url: running.url })
				})
			);
			expect(registered.ok).toBe(true);
			expect(yield* next).toContain('"accounts":[{"channel":"telegram","account":"123"}]');
		})
	);
	it.live(
		'WhatsApp pairs with no phone, hears a customer and answers through the real provider',
		() =>
			Effect.gen(function* () {
				const running = yield* simulator,
					h = yield* host(provider(running.url, 'simulated-whatsapp'), fetch);
				yield* required(h.link.pair)({});
				yield* connected(h);
				expect(h.values.size).toBeGreaterThan(0);
				const account = accountOf(h).account;
				expect(
					(yield* inbound(running.url, { account: 'nobody', from: '65', text: 'hi' })).status
				).toBe(409);
				expect(
					(yield* inbound(running.url, {
						channel: 'whatsapp',
						account,
						from: '+65 9123 4567',
						name: 'Ana',
						text: 'Is my order ready?'
					})).status
				).toBe(200);
				yield* until(() => h.events.length > 0);
				expect(h.events[0]).toMatchObject({
					kind: 'messages',
					messages: [
						{
							text: 'Is my order ready?',
							thread: '6591234567@s.whatsapp.net',
							from: { handle: '6591234567@s.whatsapp.net', name: 'Ana' },
							group: false
						}
					]
				});
				const reply = yield* required(h.link.send)(
					{ id: 'm1', to: '6591234567@s.whatsapp.net', text: 'Yes, it ships today' },
					[]
				);
				// WhatsApp keeps the id the sender chose, so the receipt names the reference stored before the send
				expect(h.events.at(-1)).toMatchObject({ kind: 'outbound_ref', message: 'm1', ...reply });
				expect(running.messages().at(-1)).toMatchObject({
					channel: 'whatsapp',
					direction: 'out',
					peer: '6591234567',
					text: 'Yes, it ships today'
				});
			})
	);
	it.live(
		'a WhatsApp group carries its name, who wrote, a mention and a file; the answer goes to the group',
		() =>
			Effect.gen(function* () {
				const running = yield* simulator,
					h = yield* host(provider(running.url, 'simulated-whatsapp'), fetch);
				yield* required(h.link.pair)({});
				yield* connected(h);
				const account = accountOf(h).account,
					said = {
						channel: 'whatsapp',
						account,
						from: '+65 9123 4567',
						name: 'Ana',
						group: { id: '120363000000000001', name: 'Acme x Us' }
					};
				yield* inbound(running.url, {
					...said,
					text: 'See the form',
					file: {
						name: 'form.pdf',
						mime: 'application/pdf',
						data: Buffer.from('%PDF-1.7').toString('base64')
					}
				});
				yield* until(() => h.events.length > 0);
				expect(h.events[0]).toMatchObject({
					messages: [
						{
							text: 'See the form',
							thread: '120363000000000001@g.us',
							title: 'Acme x Us',
							group: true,
							invocation: 'ambient',
							from: { handle: '6591234567@s.whatsapp.net', name: 'Ana' },
							attachments: [{ name: 'form.pdf', mime: 'application/pdf', bytes: 8, bin: 0 }]
						}
					]
				});
				yield* inbound(running.url, { ...said, text: '@us is it done?', mention: true });
				yield* until(() => h.events.length > 1);
				expect(h.events[1]).toMatchObject({
					messages: [{ text: '@us is it done?', invocation: 'mention' }]
				});
				yield* required(h.link.send)(
					{ id: 'm1', to: '120363000000000001@g.us', text: 'Tomorrow' },
					[]
				);
				expect(running.messages().at(-1)).toMatchObject({
					direction: 'out',
					peer: '120363000000000001',
					text: 'Tomorrow'
				});
			})
	);
	it.live('Telegram pairs, takes an update on its real webhook and answers', () =>
		Effect.gen(function* () {
			const running = yield* simulator;
			const hook = yield* hookServer,
				h = yield* host(provider(running.url, 'simulated-telegram'), fetch, undefined, {
					webhook_url: hook.url
				}),
				run = yield* Effect.context<never>();
			hook.route.to = (request) => Effect.runPromiseWith(run)(required(h.link.webhook)(request));
			yield* required(h.link.pair)({ token: '123456:simulated' });
			expect(accountOf(h).account).toBe('@simulated_123456_bot');
			expect(
				(yield* inbound(running.url, {
					channel: 'telegram',
					account: '123456',
					from: '555',
					name: 'Ana',
					text: 'Hello bot'
				})).status
			).toBe(200);
			expect(h.events[0]).toMatchObject({
				kind: 'messages',
				messages: [{ text: 'Hello bot', from: { handle: '555', name: 'Ana' }, group: false }]
			});
			yield* required(h.link.send)({ id: 'm1', to: '555', text: 'Hello Ana' }, []);
			expect(running.messages().at(-1)).toMatchObject({
				channel: 'telegram',
				direction: 'out',
				peer: '555',
				text: 'Hello Ana'
			});
			// The provider can reply before its inbound webhook has answered.
			const received = Promise.withResolvers<void>(),
				release = Promise.withResolvers<void>();
			hook.route.to = async (request) => {
				const accepted = await Effect.runPromiseWith(run)(required(h.link.webhook)(request));
				received.resolve();
				await release.promise;
				await fetch(`${running.url}/bot321:simulated/sendMessage`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ chat_id: '555', text: 'Another bot' })
				});
				await Effect.runPromiseWith(run)(
					required(h.link.send)({ id: 'm2', to: '555', text: 'The reply' }, [])
				);
				return accepted;
			};
			const customer = {
				channel: 'telegram',
				account: '123456',
				from: '555',
				text: 'Can you answer?',
				wait_for_reply: true
			};
			const waiting = yield* Effect.forkChild(inbound(running.url, customer));
			yield* Effect.promise(() => received.promise);
			const duplicate = yield* inbound(running.url, customer);
			release.resolve();
			expect(duplicate.status).toBe(409);
			const answer = yield* Fiber.join(waiting);
			expect(yield* Effect.promise(() => answer.json())).toMatchObject({
				replies: ['The reply']
			});
		})
	);
	it.live('a dropped delivery and a delete with no event show only in the platform’s history', () =>
		Effect.gen(function* () {
			const running = yield* simulator;
			const hook = yield* hookServer,
				h = yield* host(provider(running.url, 'simulated-chat'), fetch, undefined, {
					webhook_url: hook.url
				}),
				run = yield* Effect.context<never>();
			hook.route.to = (request) => Effect.runPromiseWith(run)(required(h.link.webhook)(request));
			yield* required(h.link.pair)({});
			const account = accountOf(h).account,
				sent = (body: object) =>
					inbound(running.url, { channel: 'chat', account, from: '555', ...body }).pipe(
						Effect.flatMap((response) =>
							Effect.promise(() => response.json()).pipe(
								Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String })))
							)
						)
					);
			const kept = yield* sent({ text: 'stays' }),
				gone = yield* sent({ text: 'goes' });
			yield* sent({ text: 'lost on the way', drop: true });
			expect(h.events).toHaveLength(2);
			yield* Effect.promise(() =>
				fetch(`${running.url}/chat/delete`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ account, id: gone.id })
				})
			);
			expect(h.events).toHaveLength(2);
			const page = yield* required(h.link.reconcile)('555', '2020-01-01T00:00:00.000Z');
			expect(page.complete).toBe(true);
			expect(page.messages).toHaveLength(2);
			expect(page.messages[0]).toMatchObject({ id: kept.id, text: 'stays' });
			expect(page.messages[1]).toMatchObject({ text: 'lost on the way' });
			yield* required(h.link.send)({ to: '555', text: 'Answered' }, []);
			expect(running.messages().at(-1)).toMatchObject({ direction: 'out', text: 'Answered' });
		})
	);
});
