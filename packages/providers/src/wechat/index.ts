// WeChat Official Account on `chatProvider`: Safe-mode AES webhook, single-flight token cache, and customer-service send.
import { createDecipheriv, createHash } from 'node:crypto';
import { Option, Schema } from 'effect';
import type { Json } from 'effect/Schema';
import type { ProviderDef } from '../abi.ts';
import {
	chatProvider,
	nothing,
	PlatformError,
	Unverified,
	type ChatConnection,
	type ChatHost,
	type ChatPlatform,
	type Incoming
} from '../chat/adapter.ts';
import { blobOf, same } from '../util.ts';

const API = 'https://api.weixin.qq.com';
const IMAGE = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/bmp']);
const MEDIA_TIMEOUT_MS = 3000;
const Answer = Schema.Struct({
	access_token: Schema.optionalKey(Schema.String),
	expires_in: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
	errcode: Schema.optionalKey(Schema.Number),
	errmsg: Schema.optionalKey(Schema.String),
	media_id: Schema.optionalKey(Schema.String)
});
/** `media/get` answers bytes, or JSON: a video's `video_url`, or a refusal. */
const decodeMedia = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			video_url: Schema.optionalKey(Schema.String),
			errcode: Schema.optionalKey(Schema.Number),
			errmsg: Schema.optionalKey(Schema.String)
		})
	)
);
type Download = { readonly type: string; readonly body: Uint8Array };

const apiCall = async (host: ChatHost, url: string | URL, init?: RequestInit) => {
	const response = await host.fetch(url, init);
	let raw: unknown;
	try {
		raw = await response.json();
	} catch {
		throw new PlatformError('WeChat response is malformed', 502);
	}
	const answer = await Schema.decodeUnknownPromise(Answer)(raw).catch(() => {
		throw new PlatformError('WeChat response is malformed', 502);
	});
	if (response.status >= 400)
		throw new PlatformError(`WeChat ${response.status}: ${answer.errmsg ?? ''}`, response.status);
	return answer;
};

const fetchToken = async (host: ChatHost, appId: string, appSecret: string) => {
	const u = new URL('/cgi-bin/token', API);
	u.searchParams.set('grant_type', 'client_credential');
	u.searchParams.set('appid', appId);
	u.searchParams.set('secret', appSecret);
	const answer = await apiCall(host, u);
	if (!answer.access_token)
		throw new PlatformError(`WeChat token: ${answer.errmsg ?? ''} (${answer.errcode ?? ''})`, 502);
	const expires = Number(answer.expires_in ?? 7200);
	return {
		token: answer.access_token,
		ttl: Number.isFinite(expires) ? Math.max(0, (expires - 300) * 1000) : 0
	};
};

const platform: ChatPlatform<'webhook'> = {
	driver: 'wechat',
	id: 'official_account',
	label: { en: 'WeChat Official Account', zh: '微信公众号' },
	via: { en: 'Official API', zh: '官方 API' },
	consistency: 'webhook',
	guide: 'https://mp.weixin.qq.com',
	unpaired_status: 404,
	steps: [
		{
			text: {
				en: 'In the WeChat Official Accounts Platform, open Settings and Development → Basic Configuration.',
				zh: '在微信公众平台打开 设置与开发 → 基本配置。'
			},
			href: 'https://mp.weixin.qq.com'
		},
		{
			text: {
				en: "Copy the AppID and AppSecret, and add this host's outbound IP to the IP whitelist.",
				zh: '复制 AppID 和 AppSecret，并将本主机的出站 IP 加入 IP 白名单。'
			}
		},
		{
			text: {
				en: 'Under Server Configuration: paste this URL, choose a Token, generate an EncodingAESKey, set Message Encryption to Safe Mode, then enable it.',
				zh: '在服务器配置中：粘贴此 URL，设置 Token，生成 EncodingAESKey，将消息加解密方式设为安全模式，然后启用。'
			},
			copy: 'webhook_url'
		},
		{
			text: {
				en: 'Paste the four values below. Replies reach a follower within 48 hours of their last message.',
				zh: '在下方粘贴这四个值。回复仅能在关注者最后一条消息后的 48 小时内送达。'
			}
		}
	],
	fields: [
		{
			name: 'appId',
			label: { en: 'AppID', zh: 'AppID' },
			hint: { en: 'wx…', zh: 'wx…' },
			validate: (v) =>
				!v
					? 'The AppID is required'
					: !/^wx[0-9a-f]{16}$/i.test(v)
						? 'The AppID does not look right'
						: undefined
		},
		{
			name: 'appSecret',
			label: { en: 'AppSecret', zh: 'AppSecret' },
			secret: true,
			validate: (v) => (!v ? 'The AppSecret is required' : undefined)
		},
		{
			name: 'token',
			label: { en: 'Token', zh: '令牌（Token）' },
			secret: true,
			validate: (v) =>
				!v
					? 'The Token is required'
					: !/^[A-Za-z0-9]{3,32}$/.test(v)
						? 'The Token does not look right'
						: undefined
		},
		{
			name: 'encodingAesKey',
			label: { en: 'EncodingAESKey', zh: '消息加解密密钥（EncodingAESKey）' },
			secret: true,
			hint: { en: '43 characters', zh: '43 个字符' },
			validate: (v) =>
				!v
					? 'The EncodingAESKey is required'
					: !/^[A-Za-z0-9]{43}$/.test(v)
						? 'The EncodingAESKey does not look right'
						: undefined
		}
	],
	test_to: {
		name: 'to',
		label: { en: 'Follower openid', zh: '关注者 openid' },
		hint: {
			en: 'Someone who messaged the account in the last 48 hours',
			zh: '48 小时内给公众号发过消息的人'
		}
	},
	async verify({ appId = '', appSecret = '' }, host) {
		await fetchToken(host, appId, appSecret);
		return {};
	},
	async connect({ appId = '', appSecret = '', token = '', encodingAesKey = '' }, host) {
		if (!appId || !appSecret || !token || !encodingAesKey)
			throw new PlatformError('WeChat credentials are incomplete', 400);
		const now = () => host.now?.() ?? Date.now();
		let gen = 0;
		let cached: { readonly token: string; readonly expiresAt: number } | null = null;
		let inflight: Promise<string> | null = null;
		const invalidate = () => {
			gen += 1;
			cached = null;
			inflight = null;
		};
		const accessToken = (fresh = false): Promise<string> => {
			if (fresh) invalidate();
			if (cached !== null && now() < cached.expiresAt) return Promise.resolve(cached.token);
			if (inflight !== null) return inflight;
			const current = gen;
			const run: Promise<string> = Promise.resolve().then(async () => {
				try {
					const got = await fetchToken(host, appId, appSecret);
					if (gen === current) cached = { token: got.token, expiresAt: now() + got.ttl };
					return got.token;
				} finally {
					if (inflight === run) inflight = null;
				}
			});
			inflight = run;
			return run;
		};
		const download = async (url: string | URL, signal: AbortSignal): Promise<Download> => {
			const response = await host.fetch(url, { signal });
			if (response.status >= 400) throw new PlatformError('WeChat media request failed', 502);
			return {
				type: response.headers.get('content-type') ?? '',
				body: new Uint8Array(await response.arrayBuffer())
			};
		};
		const media = async (id: string, signal: AbortSignal, fresh = false): Promise<Download> => {
			const u = new URL('/cgi-bin/media/get', API);
			u.searchParams.set('access_token', await accessToken(fresh));
			u.searchParams.set('media_id', id);
			const got = await download(u, signal);
			if (!/json|text\/plain/.test(got.type)) return got;
			const answer = Option.getOrUndefined(decodeMedia(new TextDecoder().decode(got.body)));
			if (answer?.video_url !== undefined) return download(answer.video_url, signal);
			if (!fresh && (answer?.errcode === 40001 || answer?.errcode === 42001))
				return media(id, signal, true);
			throw new PlatformError(`WeChat media/get: ${answer?.errcode ?? got.type}`, 502);
		};
		const custom = async (path: string, body: Json): Promise<void> => {
			for (const fresh of [false, true]) {
				const u = new URL(`/cgi-bin/message/custom/${path}`, API);
				u.searchParams.set('access_token', await accessToken(fresh));
				const answer = await apiCall(host, u, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body)
				});
				if ((answer.errcode ?? 0) === 0) return;
				if (fresh || (answer.errcode !== 40001 && answer.errcode !== 42001))
					throw new PlatformError(
						`WeChat ${path}: ${answer.errmsg ?? ''} (${answer.errcode})`,
						answer.errcode === -1
							? 503
							: answer.errcode === 45009 || answer.errcode === 45047
								? 429
								: 400,
						undefined,
						String(answer.errcode)
					);
			}
		};
		const connection: ChatConnection<'webhook'> = {
			account: appId,
			about: { account: appId },
			async unpair() {
				invalidate();
			},
			async deliver(request, body) {
				const q = new URL(request.url).searchParams,
					ts = q.get('timestamp') ?? '',
					nonce = q.get('nonce') ?? '';
				if (request.method === 'GET') {
					if (!same(q.get('signature') ?? '', wechatSignature(token, ts, nonce)))
						throw new Unverified('bad signature');
					return nothing(new Response(q.get('echostr') ?? ''));
				}
				const encrypted = xmlField(body, 'Encrypt');
				if (
					encrypted === null ||
					!same(q.get('msg_signature') ?? '', wechatSignature(token, ts, nonce, encrypted))
				)
					throw new Unverified('bad signature');
				let plain: string;
				try {
					plain = wechatDecrypt(encrypted, encodingAesKey, appId);
				} catch {
					throw new Unverified('WeChat ciphertext was refused');
				}
				const parsed = wechatMessage(plain);
				if (parsed === null) return nothing(new Response('success'));
				const { message, media: file } = parsed;
				return {
					messages: [
						{
							...message,
							files:
								file === null
									? []
									: [
											{
												name: file.name,
												mime: file.mime,
												bytes: 0,
												// the platform gives up after five seconds and delivers again: a file not held by then stays named
												fetch: async () => {
													const ac = new AbortController();
													const timer = setTimeout(() => ac.abort(), MEDIA_TIMEOUT_MS);
													try {
														const got = await media(file.id, ac.signal);
														return { bytes: got.body, mime: got.type.split(';')[0] || file.mime };
													} finally {
														clearTimeout(timer);
													}
												}
											}
										]
						}
					],
					response: new Response('success')
				};
			},
			async send(thread, text, key, files) {
				const links = await Promise.all(
					files
						.filter((file) => !IMAGE.has(file.mime))
						.map((file) =>
							file
								.url(604_800)
								.then((url) => `${file.name}: ${url}`)
								.catch(() => {
									throw new PlatformError(
										`${file.name}: this host serves no file link the provider can fetch`,
										400
									);
								})
						)
				);
				await custom('send', { touser: thread, msgtype: 'text', text: { content: text } });
				for (const content of links)
					await custom('send', { touser: thread, msgtype: 'text', text: { content } });
				for (const file of files.filter((item) => IMAGE.has(item.mime))) {
					const form = new FormData();
					form.set('media', blobOf(file), file.name);
					const u = new URL('/cgi-bin/media/upload', API);
					u.searchParams.set('access_token', await accessToken());
					u.searchParams.set('type', 'image');
					const answer = await apiCall(host, u, { method: 'POST', body: form });
					if (!answer.media_id)
						throw new PlatformError(
							`WeChat media/upload: ${answer.errmsg ?? ''} (${answer.errcode ?? ''})`,
							400
						);
					await custom('send', {
						touser: thread,
						msgtype: 'image',
						image: { media_id: answer.media_id }
					});
				}
				// the API answers no id, and a retry of this message must name the same one
				return { id: `wx-${key}` };
			},
			typing: (thread, on) =>
				custom('typing', { touser: thread, command: on ? 'Typing' : 'CancelTyping' })
		};
		return connection;
	}
};

export function wechat(): ProviderDef {
	return chatProvider(platform);
}

/** SHA-1 over the sorted, concatenated parts: the platform's `signature` (Token, timestamp, nonce) and `msg_signature` (plus the ciphertext). */
export const wechatSignature = (...parts: string[]): string =>
	createHash('sha1')
		.update([...parts].sort().join(''))
		.digest('hex');

/** Safe mode: AES-256-CBC under the EncodingAESKey (its first 16 bytes the IV), PKCS#7 over 32-byte blocks; `random(16) · len(4) · msg · appId`. */
export function wechatDecrypt(encrypted: string, encodingAesKey: string, appId: string): string {
	const key = Buffer.from(`${encodingAesKey}=`, 'base64');
	const d = createDecipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false);
	const padded = Buffer.concat([d.update(Buffer.from(encrypted, 'base64')), d.final()]);
	const pad = padded[padded.length - 1];
	if (pad === undefined || pad < 1 || pad > 32) throw new Error('bad padding');
	const body = padded.subarray(16, padded.length - pad),
		len = body.readUInt32BE(0);
	if (body.subarray(4 + len).toString('utf8') !== appId)
		throw new Error("another account's message");
	return body.subarray(4, 4 + len).toString('utf8');
}

/** `<Tag><![CDATA[…]]></Tag>` or `<Tag>…</Tag>`, the flat XML the platform sends. */
export const xmlField = (xml: string, tag: string): string | null => {
	const m = new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</${tag}>`).exec(xml);
	return m === null ? null : (m[1] ?? m[2] ?? null);
};

/** The file a message names by `MediaId`, which the link downloads before it emits the event. */
type WechatMedia = { readonly id: string; readonly name: string; readonly mime: string };
const lines = (...parts: readonly (string | null)[]) =>
	parts.filter((part) => part !== null && part !== '').join('\n');

/**
 * One decrypted message → the wire message and its file; `null` for events (follow, menu clicks), which are no message.
 * The platform redelivers for three retries: `MsgId` keys them, `FromUserName` and `CreateTime` where a push has none.
 */
function wechatMessage(xml: string): { message: Incoming; media: WechatMedia | null } | null {
	const type = xmlField(xml, 'MsgType'),
		from = xmlField(xml, 'FromUserName'),
		at = Number(xmlField(xml, 'CreateTime')),
		mediaId = xmlField(xml, 'MediaId');
	if (type === null || type === 'event' || from === null || !Number.isFinite(at)) return null;
	const id = xmlField(xml, 'MsgId') ?? `${from}:${at}`,
		format = xmlField(xml, 'Format')?.toLowerCase() ?? 'amr',
		[mime, extension] =
			type === 'image'
				? ['image/jpeg', 'jpg']
				: type === 'voice'
					? [`audio/${format}`, format]
					: ['video/mp4', 'mp4'];
	const media = mediaId === null ? null : { id: mediaId, name: `wechat-${id}.${extension}`, mime };
	return {
		media,
		message: {
			id,
			thread: from,
			sent_at: new Date(at * 1000).toISOString(),
			from: { handle: from, name: null },
			text:
				type === 'location'
					? lines(
							xmlField(xml, 'Label'),
							`${xmlField(xml, 'Location_X')}, ${xmlField(xml, 'Location_Y')}`
						)
					: type === 'link'
						? lines(xmlField(xml, 'Title'), xmlField(xml, 'Description'), xmlField(xml, 'Url'))
						: (xmlField(xml, 'Content') ?? '')
		}
	};
}
