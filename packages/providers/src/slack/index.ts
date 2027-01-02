// Slack app on `chatProvider`: Events API webhook, replay-checked HMAC, files upload v2, channel discovery, and history reconciliation.
import { createHmac } from 'node:crypto';
import { Effect, Option, Predicate, Schema } from 'effect';
import type { Json } from 'effect/Schema';
import type { ProviderDef } from '../abi.ts';
import {
	BadRequest,
	chatProvider,
	laterParts,
	nothing,
	PlatformError,
	Unverified,
	type ChatConnection,
	type ChatHost,
	type ChatPlatform,
	type Incoming,
	type IncomingFile,
	type Tombstone
} from '../chat/adapter.ts';
import { decode, decodeJson } from '../chat/http.ts';
import { same, str } from '../util.ts';

const API = 'https://slack.com/api';
const LIMITED = new Set(['ratelimited', 'rate_limited']);
const TRANSIENT = new Set([
	'internal_error',
	'fatal_error',
	'service_unavailable',
	'request_timeout'
]);
const SKEW_S = 300;
const MEDIA_MAX = 20 * 1024 * 1024;
const REPLY_THREADS = 10;
const Answer = Schema.StructWithRest(
	Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.String) }),
	[Schema.Record(Schema.String, Schema.Unknown)]
);
const Auth = Schema.Struct({
	user_id: Schema.String,
	team: Schema.String,
	team_id: Schema.String,
	user: Schema.String
});
const Sent = Schema.Struct({ channel: Schema.String, ts: Schema.String });
const Upload = Schema.Struct({ upload_url: Schema.String, file_id: Schema.String });
const Opened = Schema.Struct({ channel: Schema.Struct({ id: Schema.String }) });
const Payload = Schema.Record(Schema.String, Schema.Json);
const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Payload));
const History = Schema.Struct({
	messages: Schema.Array(Payload),
	has_more: Schema.optionalKey(Schema.Boolean),
	response_metadata: Schema.optionalKey(
		Schema.Struct({ next_cursor: Schema.optionalKey(Schema.String) })
	)
});
const Channels = Schema.Struct({
	channels: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				name: Schema.optionalKey(Schema.String)
			})
		)
	)
});

const isRefused = (error: unknown): boolean =>
	error instanceof PlatformError &&
	error.status >= 400 &&
	error.status < 500 &&
	error.status !== 429;

const apiCall = async <A>(
	host: ChatHost,
	schema: Schema.Decoder<A>,
	token: string,
	method: string,
	body: Json | URLSearchParams
): Promise<A> => {
	const response = await host.fetch(`${API}/${method}`, {
		method: 'POST',
		headers: {
			authorization: `Bearer ${token}`,
			...(body instanceof URLSearchParams ? {} : { 'content-type': 'application/json' })
		},
		body: body instanceof URLSearchParams ? body : JSON.stringify(body)
	});
	const answer = await decodeJson(
		Answer,
		response,
		`Slack ${method}: malformed answer`,
		`Slack ${method}: response was not JSON`
	);
	if (!answer.ok) {
		const error = answer.error ?? '';
		throw new PlatformError(
			`Slack ${method}: ${answer.error ?? response.status}`,
			response.status >= 400
				? response.status
				: LIMITED.has(error)
					? 429
					: TRANSIENT.has(error)
						? 503
						: 400,
			undefined,
			answer.error
		);
	}
	return decode(schema, answer, `Slack ${method}: malformed result`);
};

const platform: ChatPlatform<'history'> = {
	driver: 'slack',
	id: 'slack',
	label: { en: 'Slack app', zh: 'Slack 应用' },
	via: { en: 'Official API', zh: '官方 API' },
	consistency: 'history',
	guide: 'https://api.slack.com/apps',
	unpaired_status: 401,
	steps: [
		{
			text: {
				en: 'Create a Slack app for your workspace ("From scratch").',
				zh: '为您的 Slack 工作区创建一个应用（“From scratch”）。'
			},
			href: 'https://api.slack.com/apps'
		},
		{
			text: {
				en: 'OAuth & Permissions → Bot Token Scopes: add chat:write, files:read, files:write, channels:history, groups:history, im:history, im:write, mpim:history, users:read. Install the app to the workspace.',
				zh: 'OAuth & Permissions → Bot Token Scopes：添加 chat:write、files:read、files:write、channels:history、groups:history、im:history、im:write、mpim:history、users:read，然后将应用安装到工作区。'
			}
		},
		{
			text: {
				en: 'Event Subscriptions: turn them on and paste this Request URL; subscribe to the bot events message.channels, message.groups, message.im and message.mpim.',
				zh: 'Event Subscriptions：开启后粘贴此 Request URL；订阅机器人事件 message.channels、message.groups、message.im 和 message.mpim。'
			},
			copy: 'webhook_url'
		},
		{
			text: {
				en: 'Paste the Bot User OAuth Token (xoxb-…) and, from Basic Information, the Signing Secret below. Invite the bot to a channel with /invite.',
				zh: '在下方粘贴 Bot User OAuth Token（xoxb-…）以及 Basic Information 中的 Signing Secret。用 /invite 将机器人邀请到频道。'
			}
		}
	],
	fields: [
		{
			name: 'botToken',
			label: { en: 'Bot User OAuth Token', zh: 'Bot User OAuth 令牌' },
			secret: true,
			hint: 'xoxb-…',
			validate: (v) =>
				!v
					? 'The bot token is required'
					: !/^xoxb-/.test(v)
						? 'The bot token does not look right'
						: undefined
		},
		{
			name: 'signingSecret',
			label: { en: 'Signing Secret', zh: '签名密钥' },
			secret: true,
			validate: (v) =>
				!v
					? 'The signing secret is required'
					: !/^[0-9a-f]{16,}$/i.test(v)
						? 'The signing secret does not look right'
						: undefined
		}
	],
	test_to: {
		name: 'to',
		label: { en: 'Channel id', zh: '频道 ID' },
		hint: { en: 'C… — a channel the bot is in', zh: 'C…——机器人所在的频道' }
	},
	async verify({ botToken = '' }, host) {
		const account = await apiCall(host, Auth, botToken, 'auth.test', {});
		return {
			botUser: account.user_id,
			team: account.team,
			teamId: account.team_id,
			botName: account.user
		};
	},
	async connect(settings, host, kept) {
		const botToken = settings['botToken'] ?? '',
			signingSecret = settings['signingSecret'] ?? '',
			botUser = kept?.['botUser'] ?? '',
			team = kept?.['team'] ?? '',
			teamId = kept?.['teamId'] ?? '',
			botName = kept?.['botName'] ?? '';
		if (!botToken || !signingSecret)
			throw new PlatformError('Slack credentials are incomplete', 400);
		/** Without `files:read` Slack answers its sign-in page, so only the declared size proves these are the file's bytes. */
		const bytesOf = async (url: string, size: number) => {
			const response = await host.fetch(url, {
				headers: { authorization: `Bearer ${botToken}` }
			});
			const bytes = new Uint8Array(await response.arrayBuffer());
			if (response.status >= 400 || bytes.byteLength !== size)
				throw new PlatformError(
					'Slack file download failed',
					response.status >= 400 ? response.status : 502
				);
			return bytes;
		};
		const connection: ChatConnection<'history'> = {
			account: botName,
			about: { workspace: team, team: teamId, botName },
			async deliver(request, body) {
				if (!slackVerified(request.headers, body, signingSecret, host.now?.() ?? Date.now()))
					throw new Unverified('bad signature');
				const payload = decodePayload(body);
				if (Option.isNone(payload)) throw new BadRequest('Slack payload is not JSON');
				if (payload.value['type'] === 'url_verification')
					return nothing(Response.json({ challenge: payload.value['challenge'] }));
				const parsed = slackEvent(payload.value, botUser, bytesOf);
				return parsed === null ? nothing() : { messages: [parsed] };
			},
			async send(thread, text, _key, files) {
				const [to = '', ts] = thread.split(':');
				// `@<member id>`: a direct message, in the app's DM with that person
				const channel = to.startsWith('@')
					? (await apiCall(host, Opened, botToken, 'conversations.open', { users: to.slice(1) }))
							.channel.id
					: to;
				const sent = await apiCall(host, Sent, botToken, 'chat.postMessage', {
					channel,
					text,
					// no unfurl: Slack fetches a linked page or image with no click, so a link could carry data out
					unfurl_links: false,
					unfurl_media: false,
					...(ts === undefined ? {} : { thread_ts: ts })
				});
				await laterParts(async () => {
					const uploaded: { id: string; title: string }[] = [];
					for (const file of files) {
						const got = await apiCall(
							host,
							Upload,
							botToken,
							'files.getUploadURLExternal',
							new URLSearchParams({ filename: file.name, length: String(file.bytes.byteLength) })
						);
						const response = await host.fetch(got.upload_url, {
							method: 'POST',
							headers: { 'content-type': file.mime },
							body: file.bytes.slice()
						});
						if (response.status >= 400)
							throw new PlatformError(`Slack file upload: ${response.status}`, response.status);
						uploaded.push({ id: got.file_id, title: file.name });
					}
					if (uploaded.length > 0)
						await apiCall(
							host,
							Schema.Unknown,
							botToken,
							'files.completeUploadExternal',
							new URLSearchParams({
								files: JSON.stringify(uploaded),
								channel_id: channel,
								...(ts === undefined ? {} : { thread_ts: ts })
							})
						);
				});
				return { id: `${sent.channel}:${sent.ts}` };
			},
			async history(thread, since) {
				const [channel = '', parent] = thread.split(':'),
					oldest = String(Date.parse(since) / 1000);
				const read = (method: string, more: { readonly [k: string]: string }) =>
					apiCall(
						host,
						History,
						botToken,
						method,
						new URLSearchParams({ channel, oldest, inclusive: 'true', ...more })
					);
				const replies = async (ts: string) => {
					const page = await read('conversations.replies', { ts });
					return {
						...page,
						messages: page.messages.filter((message) => message['ts'] !== ts)
					};
				};
				const wire = (messages: readonly (typeof Payload.Type)[]) =>
					messages.flatMap((m) => {
						const parsed = slackMessage({ ...m, channel }, botUser);
						return parsed === null ? [] : [parsed];
					});
				// one answer per read, with no cursor: a delete cannot move anything under it
				const whole = (page: typeof History.Type) =>
					page.has_more !== true && !page.response_metadata?.next_cursor;
				return Effect.runPromise(
					Effect.tryPromise({
						try: async () => {
							if (parent !== undefined) {
								const page = await replies(parent);
								return { messages: wire(page.messages), complete: whole(page) };
							}
							// ponytail: one page of 999, and the newest 10 reply threads; past that it repairs what it shows and deletes nothing
							const page = await read('conversations.history', { limit: '999' });
							const messages = wire(page.messages.toReversed());
							// a first reply missed while down opens a thread the engine cannot name yet, so it never asks for it
							for (const started of page.messages
								.filter((message) => Number(message['latest_reply']) >= Number(oldest))
								.slice(0, REPLY_THREADS))
								messages.push(...wire((await replies(String(started['ts']))).messages));
							return { messages, complete: whole(page) };
						},
						catch: (error) => error
					}).pipe(
						// the engine ends its pass on a refusal: a thread the bot cannot read costs only that thread
						Effect.catchIf(isRefused, () => Effect.succeed({ messages: [], complete: false }))
					)
				);
			},
			discover() {
				return Effect.runPromise(
					Effect.tryPromise({
						try: () =>
							apiCall(
								host,
								Channels,
								botToken,
								'conversations.list',
								new URLSearchParams({
									types: 'public_channel,private_channel',
									exclude_archived: 'true',
									limit: '200'
								})
							),
						catch: (error) => error
					}).pipe(
						Effect.map((page) =>
							(page.channels ?? []).map((ch) => ({
								id: ch.id,
								label: ch.name !== undefined && ch.name !== '' ? `#${ch.name}` : ch.id
							}))
						),
						Effect.catchIf(isRefused, () => Effect.succeed([]))
					)
				);
			}
		};
		return connection;
	}
};

export function slack(): ProviderDef {
	return chatProvider(platform);
}

/** `X-Slack-Signature` over `v0:<timestamp>:<raw body>`; a timestamp more than five minutes off is a replay. */
function slackVerified(headers: Headers, body: string, secret: string, nowMs: number): boolean {
	const ts = headers.get('x-slack-request-timestamp') ?? '',
		sig = headers.get('x-slack-signature') ?? '';
	if (!/^\d+$/.test(ts) || Math.abs(nowMs / 1000 - Number(ts)) > SKEW_S) return false;
	return same(sig, `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`);
}

const instant = (ts: string) => new Date(Number(ts) * 1000).toISOString();
const filesOf = (
	e: Readonly<Record<string, unknown>>,
	bytesOf?: (url: string, size: number) => Promise<Uint8Array>
): IncomingFile[] =>
	(Array.isArray(e['files']) ? e['files'] : []).flatMap((file) => {
		if (!Predicate.isObject(file) || typeof file['id'] !== 'string') return [];
		const url = str(file['url_private']),
			bytes = typeof file['size'] === 'number' ? file['size'] : 0,
			// a remote file's `url_private` is someone else's server: the bot token goes to Slack alone
			trusted = url?.startsWith('https://files.slack.com/') === true ? url : null;
		return [
			{
				name: str(file['name']) ?? str(file['title']) ?? `file-${file['id']}`,
				mime: str(file['mimetype']) ?? 'application/octet-stream',
				bytes,
				...(bytesOf !== undefined && trusted !== null && bytes <= MEDIA_MAX
					? { fetch: () => bytesOf(trusted, bytes) }
					: {})
			}
		];
	});

/** One Events API callback → the incoming message or tombstone, or `null` (a bot's own message, a change that is no edit, anything not a message). */
function slackEvent(
	payload: unknown,
	botUser: string,
	bytesOf: (url: string, size: number) => Promise<Uint8Array>
): Incoming | Tombstone | null {
	if (
		!Predicate.isObject(payload) ||
		payload['type'] !== 'event_callback' ||
		!Predicate.isObject(payload['event'])
	)
		return null;
	const e = payload['event'];
	if (e['type'] !== 'message') return null;
	if (e['subtype'] === 'message_deleted') {
		const channel = str(e['channel']),
			ts = str(e['deleted_ts']);
		return channel === null || ts === null ? null : { id: `${channel}:${ts}`, deleted: true };
	}
	if (e['subtype'] !== 'message_changed') return slackMessage(e, botUser, bytesOf);
	const changed = e['message'];
	// an unfurl or a reply count changes a message too: only `edited` or a tombstone changed what it says
	return Predicate.isObject(changed) &&
		(Predicate.isObject(changed['edited']) || changed['subtype'] === 'tombstone')
		? slackMessage(
				{ ...changed, channel: e['channel'], channel_type: e['channel_type'] },
				botUser,
				bytesOf
			)
		: null;
}

/** One message object, an event's or a history's → the incoming message or tombstone; a deleted thread parent stays as a tombstone. */
function slackMessage(
	e: Readonly<Record<string, unknown>>,
	botUser: string,
	bytesOf?: (url: string, size: number) => Promise<Uint8Array>
): Incoming | Tombstone | null {
	const channel = str(e['channel']),
		ts = str(e['ts']),
		user = str(e['user']);
	if (channel !== null && ts !== null && e['subtype'] === 'tombstone')
		return { id: `${channel}:${ts}`, deleted: true };
	if (
		(e['subtype'] !== undefined && e['subtype'] !== 'file_share') ||
		e['bot_id'] !== undefined ||
		e['user'] === botUser ||
		channel === null ||
		ts === null ||
		user === null
	)
		return null;
	const text = typeof e['text'] === 'string' ? e['text'] : '',
		thread = str(e['thread_ts']),
		edited = Predicate.isObject(e['edited']) ? str(e['edited']['ts']) : null;
	const group = e['channel_type'] !== 'im' && !channel.startsWith('D');
	return {
		id: `${channel}:${ts}`,
		thread: thread === null || thread === ts ? channel : `${channel}:${thread}`,
		sent_at: instant(ts),
		from: { handle: user, name: null },
		text,
		group,
		mentioned: botUser !== '' && text.includes(`<@${botUser}>`),
		replied_to: e['parent_user_id'] === botUser,
		reply_to: thread === null || thread === ts ? null : `${channel}:${thread}`,
		...(edited === null ? {} : { version: instant(edited) }),
		files: filesOf(e, bytesOf)
	};
}
