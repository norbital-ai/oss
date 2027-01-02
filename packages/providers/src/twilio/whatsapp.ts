// WhatsApp via Twilio: official Messages API over `chatProvider` with delivery reports and history reconciliation.
import { Schema } from 'effect';
import type { DeliveryReport } from '@norbital-ai/host-api';
import type { ProviderDef } from '../abi.ts';
import {
	chatProvider,
	laterParts,
	nothing,
	PlatformError,
	Unverified,
	type ChatConnection,
	type ChatHost,
	type ChatPlatform,
	type Incoming,
	type IncomingFile
} from '../chat/adapter.ts';
import { download, json, request as requestHttp } from '../chat/http.ts';
import { same, str } from '../util.ts';
import { twilioSignature } from './client.ts';

export { twilioSignature } from './client.ts';

const API = 'https://api.twilio.com/2010-04-01';
const STATUS: { readonly [s: string]: 'sent' | 'delivered' | 'read' | 'failed' | 'bounced' } = {
	sent: 'sent',
	delivered: 'delivered',
	read: 'read',
	failed: 'failed',
	undelivered: 'bounced'
};
const PAGE = 100;
const TWIML = () => new Response('<Response/>', { headers: { 'content-type': 'text/xml' } });
const Account = Schema.Struct({ friendly_name: Schema.optionalKey(Schema.String) });
const Sent = Schema.Struct({ sid: Schema.NonEmptyString });
const Fetched = Schema.Struct({ date_sent: Schema.NullOr(Schema.String) });
/** A page of the Messages list; `next_page_uri` carries Twilio's page token. */
const Listing = Schema.Struct({
	messages: Schema.Array(
		Schema.Struct({
			sid: Schema.NonEmptyString,
			body: Schema.NullOr(Schema.String),
			num_media: Schema.String,
			date_sent: Schema.NullOr(Schema.String),
			date_created: Schema.NullOr(Schema.String)
		})
	),
	next_page_uri: Schema.NullOr(Schema.String)
});
const MediaList = Schema.Struct({
	media_list: Schema.Array(Schema.Struct({ content_type: Schema.String }))
});

const authHeader = (accountSid: string, authToken: string) =>
	`Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;

const apiCall = async <A>(
	host: ChatHost,
	authorization: string,
	schema: Schema.Decoder<A>,
	url: string,
	form?: { readonly [k: string]: string }
): Promise<A> =>
	json(
		schema,
		await requestHttp(host.fetch, url, {
			method: form === undefined ? 'GET' : 'POST',
			headers: { authorization },
			...(form === undefined ? {} : { body: new URLSearchParams(form) })
		})
	);

const platform: ChatPlatform<'history'> = {
	driver: 'whatsapp',
	id: 'twilio',
	label: { en: 'Official (Twilio)', zh: '官方（Twilio）' },
	via: { en: 'Via Twilio', zh: '通过 Twilio' },
	consistency: 'history',
	guide: 'https://console.twilio.com/us1/develop/sms/senders/whatsapp-senders',
	unpaired_status: 404,
	steps: [
		{
			text: {
				en: 'In the Twilio Console, register a WhatsApp sender for this account (Messaging → Senders → WhatsApp senders), or use the sandbox to try it.',
				zh: '在 Twilio 控制台为此渠道注册 WhatsApp 发送方（Messaging → Senders → WhatsApp senders），或先用沙盒试用。'
			},
			href: 'https://console.twilio.com/us1/develop/sms/senders/whatsapp-senders'
		},
		{
			text: {
				en: 'On the sender, set "Webhook URL for incoming messages" to this URL (HTTP POST).',
				zh: '在该发送方上，将 “Webhook URL for incoming messages” 设为此 URL（HTTP POST）。'
			},
			copy: 'webhook_url'
		},
		{
			text: {
				en: "Paste this account's SID and auth token and the sender's number below. They are this integration's own, sealed for it alone.",
				zh: '在下方粘贴此账号的 SID、Auth Token 和发送方号码。它们仅属于此集成，并为其单独加密保存。'
			}
		}
	],
	fields: [
		{
			name: 'accountSid',
			label: { en: 'Account SID', zh: '账号 SID' },
			hint: 'AC…',
			validate: (v) =>
				!v
					? 'The account SID is required'
					: !/^AC[0-9a-f]{32}$/i.test(v)
						? 'The account SID does not look right'
						: undefined
		},
		{
			name: 'authToken',
			label: { en: 'Auth token', zh: 'Auth Token' },
			secret: true,
			validate: (v) =>
				!v
					? 'The auth token is required'
					: !/^[0-9a-f]{32}$/i.test(v)
						? 'The auth token does not look right'
						: undefined
		},
		{
			name: 'from',
			label: { en: 'WhatsApp sender number', zh: 'WhatsApp 发送方号码' },
			hint: { en: '+ and the digits, country code first', zh: '+ 加数字，国家代码在前' },
			validate: (v) =>
				!v
					? 'The sender number is required'
					: !/^\+?[1-9]\d{7,14}$/.test(v)
						? 'The sender number does not look right'
						: undefined
		}
	],
	test_to: {
		name: 'to',
		label: { en: 'Send to', zh: '发送至' },
		hint: { en: 'A WhatsApp number, + and the digits', zh: 'WhatsApp 号码，+ 加数字' }
	},
	async verify({ accountSid = '', authToken = '', from = '' }, host) {
		const normalized = from.replace(/^\+?/, '+');
		const account = await apiCall(
			host,
			authHeader(accountSid, authToken),
			Account,
			`${API}/Accounts/${accountSid}.json`
		);
		return { from: normalized, account: account.friendly_name ?? accountSid };
	},
	async connect(settings, host, kept) {
		const accountSid = settings['accountSid'] ?? '',
			authToken = settings['authToken'] ?? '',
			from = kept?.['from'] ?? settings['from'] ?? '',
			account = kept?.['account'] ?? accountSid;
		if (!accountSid || !authToken || !from)
			throw new PlatformError('Twilio credentials are incomplete', 400);
		const authorization = authHeader(accountSid, authToken);
		const connection: ChatConnection<'history'> = {
			account: from,
			about: { from, account },
			async deliver(request, body) {
				const params = Object.fromEntries(new URLSearchParams(body));
				const url = host.webhook_url + new URL(request.url).search;
				if (
					!same(
						request.headers.get('x-twilio-signature') ?? '',
						twilioSignature(authToken, url, params)
					)
				)
					throw new Unverified('bad signature', 403);
				const now = host.now?.() ?? Date.now(),
					status = params['MessageStatus'];
				if (status !== undefined && params['Body'] === undefined) {
					const kind = STATUS[status],
						provider_id = params['MessageSid'];
					if (kind !== undefined && provider_id !== undefined)
						return {
							messages: [],
							reports: [{ provider_id, report: twilioReport(kind, params, now) }],
							response: TWIML()
						};
					return nothing(TWIML());
				}
				const fromUser = str(params['From']),
					id = str(params['MessageSid']);
				if (fromUser === null || id === null) return nothing(TWIML());
				// the webhook carries no time of its own; the message resource does, and the arrival stands in for it
				const sent = await apiCall(
					host,
					authorization,
					Fetched,
					`${API}/Accounts/${accountSid}/Messages/${id}.json`
				)
					.then((row) => Date.parse(row.date_sent ?? ''))
					.catch((error) => {
						console.warn(`[providers] Twilio message ${id} date_sent lookup failed`, error);
						return Number.NaN;
					});
				const isTwilioMedia = (raw: string): boolean => {
					try {
						const parsed = new URL(raw);
						return (
							parsed.protocol === 'https:' &&
							!parsed.username &&
							!parsed.password &&
							(!parsed.port || parsed.port === '443') &&
							(parsed.hostname === 'api.twilio.com' || parsed.hostname === 'media.twiliocdn.com')
						);
					} catch {
						return false;
					}
				};
				const files: IncomingFile[] = [];
				for (let i = 0; i < Number(params['NumMedia'] ?? 0); i++) {
					const mediaUrl = params[`MediaUrl${i}`],
						mime = params[`MediaContentType${i}`] ?? 'application/octet-stream';
					if (mediaUrl === undefined) continue;
					files.push({
						name: mediaName(i, mime),
						mime,
						fetch: () => {
							if (!isTwilioMedia(mediaUrl))
								return Promise.reject(
									new PlatformError('Twilio media URL host is not permitted', 400)
								);
							return download(host.fetch, mediaUrl, { authorization });
						}
					});
				}
				return {
					messages: [
						{
							id,
							thread: fromUser,
							sent_at: new Date(Number.isNaN(sent) ? now : sent).toISOString(),
							from: { handle: fromUser, name: str(params['ProfileName']) },
							text: params['Body'] || placeOf(params),
							reply_to: str(params['OriginalRepliedMessageSid']),
							files
						}
					],
					response: TWIML()
				};
			},
			async send(thread, text, _key, files) {
				const to = thread.startsWith('whatsapp:')
					? thread
					: `whatsapp:+${thread.replace(/\D/g, '')}`;
				const links = await Promise.all(
					files.map((file) =>
						file.url(86_400).catch(() => {
							throw new PlatformError(
								`${file.name}: this host serves no file link the provider can fetch`,
								400
							);
						})
					)
				);
				const post = (body: { Body: string } | { MediaUrl: string }) =>
					apiCall(host, authorization, Sent, `${API}/Accounts/${accountSid}/Messages.json`, {
						From: `whatsapp:${from}`,
						To: to,
						...body,
						StatusCallback: host.webhook_url
					});
				const sent = await post({ Body: text });
				await laterParts(async () => {
					for (const MediaUrl of links) await post({ MediaUrl });
				});
				return { id: sent.sid };
			},
			// Twilio does not retry a 5xx by default, so a delivery it failed to make is read back here. `complete` stays
			// false: a WhatsApp revoke never leaves this list, and a row can be absent for reasons of Twilio's own.
			async history(thread, since) {
				const base = `${API}/Accounts/${accountSid}`,
					fromMs = Date.parse(since),
					messages: Incoming[] = [];
				// the filter takes a GMT date, so the instant is applied here
				const query = new URLSearchParams({
					From: thread,
					To: `whatsapp:${from}`,
					'DateSent>': since.slice(0, 10),
					PageSize: String(PAGE)
				});
				let next: string | null = `${base}/Messages.json?${query}`;
				while (next !== null) {
					const page: typeof Listing.Type = await apiCall(host, authorization, Listing, next);
					for (const row of page.messages) {
						const at = Date.parse(row.date_sent ?? row.date_created ?? '');
						if (!(at >= fromMs)) continue;
						// no bytes, and the Media resource states no size
						const media =
							Number(row.num_media) === 0
								? []
								: (
										await apiCall(
											host,
											authorization,
											MediaList,
											`${base}/Messages/${row.sid}/Media.json`
										)
									).media_list;
						messages.push({
							id: row.sid,
							thread,
							sent_at: new Date(at).toISOString(),
							from: { handle: thread, name: null },
							text: row.body ?? '',
							files: media.map((file, i) => ({
								name: mediaName(i, file.content_type),
								mime: file.content_type,
								bytes: 0
							}))
						});
					}
					next = page.next_page_uri === null ? null : new URL(page.next_page_uri, API).href;
				}
				return { messages, complete: false };
			}
		};
		return connection;
	}
};

export function twilioWhatsapp(): ProviderDef {
	return chatProvider(platform);
}

const mediaName = (index: number, mime: string) =>
	`whatsapp-${index}.${mime.split(';')[0]?.split('/')[1] ?? 'bin'}`;

/** A status callback → the report: Twilio's `ErrorCode` (e.g. 63016, outside the 24-hour window) and message as code and reason. */
function twilioReport(
	kind: 'sent' | 'delivered' | 'read' | 'failed' | 'bounced',
	p: { readonly [k: string]: string },
	now: number
): DeliveryReport {
	const at = new Date(now).toISOString();
	if (kind === 'failed' || kind === 'bounced') {
		const code = str(p['ErrorCode']);
		return {
			kind,
			at,
			provider: 'twilio',
			raw: p,
			...(code === null
				? {}
				: { code, reason: str(p['ErrorMessage']) ?? `Twilio error ${code}`, permanent: true })
		};
	}
	if (kind === 'sent') return { kind: 'sent', at, provider: 'twilio', raw: p };
	if (kind === 'delivered') return { kind: 'delivered', at, provider: 'twilio', raw: p };
	return { kind: 'read', at, provider: 'twilio', raw: p };
}

/** A shared location has no body: `Label`, `Address`, `Latitude` and `Longitude` are the message. */
const placeOf = (p: { readonly [k: string]: string }) =>
	[
		p['Label'],
		p['Address'],
		p['Latitude'] === undefined ? undefined : `${p['Latitude']}, ${p['Longitude']}`
	]
		.filter((line) => line !== undefined && line !== '')
		.join('\n');
