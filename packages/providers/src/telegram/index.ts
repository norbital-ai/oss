// Telegram bot pairing and delivery on `chatProvider` through the instance's guarded fetch.
import { createHash } from 'node:crypto';
import { Effect, Option, Predicate, Schema } from 'effect';
import type { Json } from 'effect/Schema';
import type { ProviderDef } from '../abi.ts';
import {
	BadRequest,
	chatProvider,
	nothing,
	PlatformError,
	Unverified,
	type ChatConnection,
	type ChatHost,
	type Incoming
} from '../chat/adapter.ts';
import { decode, decodeJson } from '../chat/http.ts';
import { blobOf, same, str, type Obj } from '../util.ts';

const API = 'https://api.telegram.org';
const BotSchema = Schema.Struct({ id: Schema.Number, username: Schema.optionalKey(Schema.String) });
const Answer = Schema.Struct({
	ok: Schema.Boolean,
	result: Schema.optionalKey(Schema.Unknown),
	description: Schema.optionalKey(Schema.String),
	error_code: Schema.optionalKey(Schema.Number)
});
const Sent = Schema.Struct({ message_id: Schema.Number });
const File = Schema.Struct({ file_path: Schema.String });
type Bot = { readonly id: number; readonly username?: string };
const UpdateMessage = Schema.StructWithRest(
	Schema.Struct({
		message_id: Schema.Number,
		date: Schema.Number,
		chat: Schema.Struct({
			id: Schema.Number,
			type: Schema.String,
			title: Schema.optionalKey(Schema.String)
		}),
		from: Schema.optionalKey(
			Schema.Struct({
				id: Schema.Number,
				first_name: Schema.optionalKey(Schema.String),
				last_name: Schema.optionalKey(Schema.String)
			})
		),
		text: Schema.optionalKey(Schema.String),
		caption: Schema.optionalKey(Schema.String),
		is_topic_message: Schema.optionalKey(Schema.Boolean),
		message_thread_id: Schema.optionalKey(Schema.Number),
		reply_to_message: Schema.optionalKey(
			Schema.Struct({
				message_id: Schema.Number,
				from: Schema.optionalKey(Schema.Struct({ id: Schema.Number }))
			})
		),
		edit_date: Schema.optionalKey(Schema.Number)
	}),
	[Schema.Record(Schema.String, Schema.Unknown)]
);
const Update = Schema.decodeUnknownOption(
	Schema.Struct({
		message: Schema.optionalKey(UpdateMessage),
		edited_message: Schema.optionalKey(UpdateMessage)
	})
);

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const secretOf = (value: string) =>
	createHash('sha256').update(`fuselage-telegram\u0000${value}`).digest('hex');

export function telegram(o: { readonly api?: string } = {}): ProviderDef {
	const api = o.api ?? API;
	const call = async <A>(
		host: ChatHost,
		schema: Schema.Decoder<A>,
		token: string,
		method: string,
		body: Json | FormData
	): Promise<A> => {
		const response = await host.fetch(`${api}/bot${token}/${method}`, {
			method: 'POST',
			...(body instanceof FormData
				? { body }
				: { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
		});
		const answer = await decodeJson(Answer, response, `Telegram ${method}: invalid response`);
		if (!answer.ok)
			throw new PlatformError(
				`Telegram ${method}: ${answer.description ?? response.status}`,
				answer.error_code ?? response.status
			);
		return decode(schema, answer.result, `Telegram ${method}: invalid result`);
	};
	return chatProvider({
		driver: 'telegram',
		id: 'bot',
		label: { en: 'Telegram bot', zh: 'Telegram 机器人' },
		via: { en: 'Official API', zh: '官方 API' },
		consistency: 'webhook',
		guide: 'https://t.me/BotFather',
		webhook: false,
		unpaired_status: 401,
		steps: [
			{
				text: {
					en: 'In Telegram, open @BotFather and send /newbot; choose a name and a username ending in "bot".',
					zh: '在 Telegram 中打开 @BotFather 并发送 /newbot；选择一个名称和以 “bot” 结尾的用户名。'
				},
				href: 'https://t.me/BotFather'
			},
			{
				text: {
					en: 'Copy the token BotFather answers with and paste it below. This host registers its webhook with Telegram itself.',
					zh: '复制 BotFather 回复的令牌并粘贴到下方。本主机会自行向 Telegram 注册 Webhook。'
				}
			},
			{
				text: {
					en: 'For groups: add the bot to the group; it answers when mentioned or replied to.',
					zh: '群组：将机器人加入群组；被提及或被回复时它会应答。'
				}
			}
		],
		fields: [
			{
				name: 'token',
				label: { en: 'Bot token', zh: '机器人令牌' },
				secret: true,
				hint: '123456789:AA…',
				validate: (v) =>
					!v
						? 'The bot token is required'
						: !/^\d+:[\w-]+$/.test(v)
							? 'The bot token does not look right'
							: undefined
			}
		],
		test_to: {
			name: 'to',
			label: { en: 'Chat id', zh: '聊天 ID' },
			hint: {
				en: 'Your chat id with the bot: message it first',
				zh: '您与机器人的聊天 ID：请先给它发一条消息'
			}
		},
		async connect({ token = '' }, host) {
			if (!token) throw new PlatformError('The bot token is required', 400);
			const bot = await Effect.runPromise(
				Effect.tryPromise({
					try: () => call(host, BotSchema, token, 'getMe', {}),
					catch: (error) => error
				}).pipe(
					Effect.tap(() =>
						Effect.tryPromise({
							try: () =>
								call(host, Schema.Boolean, token, 'setWebhook', {
									url: host.webhook_url,
									secret_token: secretOf(token),
									allowed_updates: ['message', 'edited_message']
								}),
							catch: (error) => error
						})
					),
					Effect.mapError((error) => {
						const message = `${error instanceof Error ? error.message : 'failed'} — pair again with a working token`;
						return error instanceof PlatformError
							? new PlatformError(message, error.status, error.retry_after_ms, error.code)
							: new PlatformError(message, 502);
					})
				)
			);
			const handle = bot.username === undefined ? null : `@${bot.username}`;
			const connection: ChatConnection<'webhook'> = {
				account: handle,
				about: handle === null ? {} : { botName: handle },
				async unpair() {
					await call(host, Schema.Boolean, token, 'deleteWebhook', {});
				},
				async deliver(request, body) {
					if (!same(request.headers.get('x-telegram-bot-api-secret-token') ?? '', secretOf(token)))
						throw new Unverified('bad secret');
					const payload = decodeBody(body);
					if (Option.isNone(payload)) throw new BadRequest('Telegram update is not JSON');
					const parsed = parseUpdate(payload.value, bot);
					if (parsed === null) return nothing();
					const { media, message } = parsed;
					return {
						messages: [
							{
								...message,
								files:
									media === null
										? []
										: [
												{
													name: media.name,
													mime: media.mime,
													...(media.bytes === undefined ? {} : { bytes: media.bytes }),
													fetch: async () => {
														const file = await call(host, File, token, 'getFile', {
															file_id: media.fileId
														});
														const response = await host.fetch(
															`${api}/file/bot${token}/${file.file_path}`
														);
														if (response.status >= 400)
															throw new PlatformError(
																`Telegram media: ${response.status}`,
																response.status
															);
														return new Uint8Array(await response.arrayBuffer());
													}
												}
											]
							}
						]
					};
				},
				async send(thread, text, _key, files) {
					const [chat = '', , topic] = thread.split(':');
					const sent = await call(host, Sent, token, 'sendMessage', {
						chat_id: chat,
						text,
						// no preview: Telegram fetches a linked page with no click, so a link could carry data out
						link_preview_options: { is_disabled: true },
						...(topic === undefined ? {} : { message_thread_id: Number(topic) })
					});
					for (const file of files) {
						const form = new FormData();
						form.set('chat_id', chat);
						form.set('document', blobOf(file), file.name);
						if (topic !== undefined) form.set('message_thread_id', topic);
						await call(host, Sent, token, 'sendDocument', form);
					}
					return { id: `${chat}:${sent.message_id}` };
				},
				// a chat action lapses by itself (5 s): there is nothing to send to stop it
				async typing(thread, on) {
					if (!on) return;
					const [chat = '', , topic] = thread.split(':');
					await call(host, Schema.Boolean, token, 'sendChatAction', {
						chat_id: chat,
						action: 'typing',
						...(topic === undefined ? {} : { message_thread_id: Number(topic) })
					});
				}
			};
			return connection;
		}
	});
}

/** Media the link downloads through the Bot API before it emits the event (its bytes become a `bin`). */
export type TelegramMedia = { fileId: string; name: string; mime: string; bytes?: number };

function parseUpdate(
	update: unknown,
	bot: Bot | null
): {
	message: Incoming;
	invocation: 'direct' | 'mention' | 'reply' | 'ambient';
	media: TelegramMedia | null;
} | null {
	const decoded = Update(update);
	if (decoded._tag === 'None') return null;
	const edited = decoded.value.edited_message !== undefined;
	const msg = decoded.value.edited_message ?? decoded.value.message;
	if (msg === undefined) return null;
	const chat = msg.chat,
		chatId = String(chat.id);
	const group = chat.type !== 'private';
	const text = msg.text ?? msg.caption ?? '';
	const name = [msg.from?.first_name, msg.from?.last_name]
		.filter((p) => p !== undefined && p !== '')
		.join(' ');
	const thread =
		msg.is_topic_message === true && msg.message_thread_id !== undefined
			? `${chatId}:thread:${msg.message_thread_id}`
			: chatId;
	const sent_at = new Date(msg.date * 1000).toISOString();
	const media = mediaOf(msg);
	const invocation = group ? invocationOf(msg, text, bot) : 'direct';
	return {
		media,
		invocation,
		message: {
			// a Bot API message id is per chat, so the chat is part of the provider id
			id: `${chatId}:${msg.message_id}`,
			thread,
			sent_at,
			text: text === '' ? said(msg) : text,
			group,
			...(group && str(chat.title) !== null ? { title: str(chat.title) } : {}),
			from: { handle: String(msg.from?.id ?? ''), name: name === '' ? null : name },
			reply_to:
				msg.reply_to_message === undefined ? null : `${chatId}:${msg.reply_to_message.message_id}`,
			mentioned: invocation === 'mention',
			replied_to: invocation === 'reply',
			...(edited ? { version: new Date((msg.edit_date ?? msg.date) * 1000).toISOString() } : {})
		}
	};
}

/** One Bot API update → the wire message (`message` or `edited_message`), or `null` for updates the link ignores. */
export function telegramUpdate(
	update: unknown,
	bot: Bot | null
): { message: Obj; media: TelegramMedia | null } | null {
	const parsed = parseUpdate(update, bot);
	if (parsed === null) return null;
	const { media, message, invocation } = parsed;
	return {
		media,
		message: {
			id: message.id,
			thread: message.thread,
			sent_at: message.sent_at,
			text: message.text,
			group: message.group ?? false,
			...(message.title === undefined ? {} : { title: message.title }),
			from: message.from,
			reply_to: message.reply_to ?? null,
			invocation,
			...(message.version === undefined ? {} : { version: message.version }),
			// named before its bytes: a file getFile refuses (over 20 MB) or a failed download stays on the message
			attachments:
				media === null ? [] : [{ name: media.name, mime: media.mime, bytes: media.bytes ?? 0 }]
		}
	};
}

/** A message's one file. `animation` also fills `document`, so the older field is enough for the same file. */
function mediaOf(msg: Readonly<Record<string, unknown>>): TelegramMedia | null {
	const sticker = Predicate.isObject(msg['sticker']) ? msg['sticker'] : {};
	const [mime, extension] =
		sticker['is_video'] === true
			? ['video/webm', '.webm']
			: sticker['is_animated'] === true
				? ['application/x-tgsticker', '.tgs']
				: ['image/webp', '.webp'];
	const photo = Array.isArray(msg['photo']) ? msg['photo'].at(-1) : undefined;
	for (const [file, fallback, suffix] of [
		[msg['document'], 'application/octet-stream', ''],
		[msg['animation'], 'video/mp4', '.mp4'],
		[msg['video'], 'video/mp4', '.mp4'],
		[msg['audio'], 'audio/mpeg', '.mp3'],
		[msg['voice'], 'audio/ogg', '.ogg'],
		[msg['video_note'], 'video/mp4', '.mp4'],
		[msg['live_photo'], 'video/mp4', '.mp4'],
		[msg['sticker'], mime, extension],
		[photo, 'image/jpeg', '.jpg']
	] as const) {
		if (!Predicate.isObject(file) || typeof file['file_id'] !== 'string') continue;
		const id = file['file_id'],
			bytes = file['file_size'];
		return {
			fileId: id,
			name: str(file['file_name']) ?? `${file === photo ? 'photo' : 'file'}-${id}${suffix}`,
			mime: str(file['mime_type']) ?? fallback,
			...(typeof bytes === 'number' ? { bytes } : {})
		};
	}
	return null;
}

/** What a message with no text says: the kinds the Bot API carries as fields, and a marker for what holds no content a bot can read. */
function said(msg: Readonly<Record<string, unknown>>): string {
	const field = (key: string) => (Predicate.isObject(msg[key]) ? msg[key] : null);
	const contact = field('contact'),
		venue = field('venue'),
		location = field('location'),
		poll = field('poll'),
		dice = field('dice'),
		titled = field('game') ?? field('invoice') ?? field('checklist');
	if (contact !== null)
		return [contact['first_name'], contact['last_name'], contact['phone_number']]
			.filter((part) => typeof part === 'string' && part !== '')
			.join(' ');
	// a venue also fills `location`
	if (venue !== null) return `${venue['title']}, ${venue['address']}`;
	if (location !== null) return `${location['latitude']}, ${location['longitude']}`;
	if (poll !== null)
		return [
			poll['question'],
			...(Array.isArray(poll['options']) ? poll['options'] : [])
				.filter(Predicate.isObject)
				.map((option) => `- ${option['text']}`)
		].join('\n');
	if (dice !== null) return `${dice['emoji']} ${dice['value']}`;
	if (titled !== null) return String(titled['title']);
	if (field('story') !== null) return '[story]';
	if (field('paid_media') !== null) return '[paid media]';
	if (field('rich_message') !== null) return '[rich message]';
	return str(field('sticker')?.['emoji']) ?? '';
}

function invocationOf(
	msg: typeof UpdateMessage.Type,
	text: string,
	bot: Bot | null
): 'mention' | 'reply' | 'ambient' {
	if (bot === null) return 'ambient';
	const handle = bot.username === undefined ? undefined : `@${bot.username.toLowerCase()}`;
	for (const e of (Array.isArray(msg['entities'])
		? msg['entities']
		: Array.isArray(msg['caption_entities'])
			? msg['caption_entities']
			: []
	).filter(Predicate.isObject)) {
		const part = text
			.slice(Number(e['offset'] ?? 0), Number(e['offset'] ?? 0) + Number(e['length'] ?? 0))
			.toLowerCase();
		if (e['type'] === 'mention' && handle !== undefined && part === handle) return 'mention';
		if (e['type'] === 'text_mention' && Predicate.isObject(e['user']) && e['user']['id'] === bot.id)
			return 'mention';
		if (e['type'] === 'bot_command' && handle !== undefined && part.endsWith(handle))
			return 'mention';
	}
	return msg.reply_to_message?.from?.id === bot.id ? 'reply' : 'ambient';
}
