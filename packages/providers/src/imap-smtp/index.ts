// Mailbox pairing, cursor ownership and delivery; SMTP and the scoped IMAP watch live in their own modules.
import { createHmac } from 'node:crypto';
import { Clock, Effect, FiberHandle, Option, Schedule, Predicate, Schema } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';
import {
	type DeliveryReport,
	type DriverOpen,
	type LinkStatus,
	OAUTH_CALLBACK,
	type OutboundAttachment
} from '@norbital-ai/host-api';
import type { Json } from 'effect/Schema';
import type { ProviderDef } from '../abi.ts';
import {
	notConnected,
	OAuthRefused,
	PairingInvalid,
	ProviderRefused,
	ProviderUnavailable,
	type ProviderFailure
} from '../errors.ts';
import { field, hostCall, same, str, withFetch } from '../util.ts';
import {
	attempt,
	authorizeUrl,
	callbackCompletion,
	grant,
	revoke,
	tokenHolder,
	Tokens,
	type OAuthApp
} from '../oauth.ts';
import { readMail, type Named, type Read } from './reports.ts';
import {
	Cursor,
	Mailbox,
	Wire,
	canSend,
	mailCall,
	type Login,
	type MailNet,
	type Method,
	type Server
} from './model.ts';
import { imap, mailboxWatch, type Reconcile } from './mailbox-watch.ts';
import { mailbox_description, METHODS, t } from './setup.ts';
import { smtp, submit } from './submit.ts';

export type MailboxOptions = {
	/** Cleartext IMAP and SMTP, no TLS: the tests' fake servers only. */
	readonly plain?: boolean;
	readonly servers?: Partial<Record<'microsoft' | 'google', { imap: Server; smtp: Server }>>;
};
const KNOWN = {
	microsoft: {
		imap: { host: 'outlook.office365.com', port: 993 },
		smtp: { host: 'smtp.office365.com', port: 587 }
	},
	google: {
		imap: { host: 'imap.gmail.com', port: 993 },
		smtp: { host: 'smtp.gmail.com', port: 465 }
	}
};
const tenantOf = (m: Mailbox) =>
	(m.method === 'microsoft' ? m.oauth.tenant : undefined) ?? 'organizations';
const appOf = (m: Mailbox, personal = false): OAuthApp =>
	m.method === 'google'
		? {
				authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
				tokenUrl: 'https://oauth2.googleapis.com/token',
				revokeUrl: 'https://oauth2.googleapis.com/revoke',
				// `openid email`: the sign-in names the mailbox, so nobody types its address
				scopes: ['https://mail.google.com/', 'openid', 'email'],
				params: { access_type: 'offline', prompt: 'consent' }
			}
		: {
				authorizeUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenantOf(m))}/oauth2/v2.0/authorize`,
				tokenUrl: `https://login.microsoftonline.com/${encodeURIComponent(tenantOf(m))}/oauth2/v2.0/token`,
				scopes: [
					'https://outlook.office.com/IMAP.AccessAsUser.All',
					...(personal ? [] : ['https://outlook.office.com/SMTP.Send']),
					'offline_access'
				]
			};

/** Who writes `Authentication-Results` for a known IMAP host: Google names itself, Microsoft names nobody. */
const RECEIVERS: ReadonlyMap<string, string | null> = new Map([
	[KNOWN.google.imap.host, 'mx.google.com'],
	[KNOWN.microsoft.imap.host, null]
]);
const receiverOf = (mailbox: Mailbox) => mailbox.authServer ?? RECEIVERS.get(mailbox.imap.host);
const PIXEL = Uint8Array.from(
	Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
);
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

const escape = (value: string) =>
	value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
const mailboxOf = Effect.fn('Mailbox.input')(function* (
	method: Method,
	input: Json,
	known: { imap: Server; smtp: Server } | undefined,
	personal: boolean,
	pixelKey: string
): Effect.fn.Return<Mailbox, PairingInvalid> {
	const get = (key: string) => (Predicate.isObject(input) ? str(input[key]) : null)?.trim() || null;
	const port = (key: string, fallback: number, label: string) =>
		Effect.suspend(() => {
			const value = get(key),
				number = value === null ? fallback : Number(value);
			return Number.isInteger(number) && number >= 1 && number <= 65535
				? Effect.succeed(number)
				: Effect.fail(new PairingInvalid({ message: `${label} is not a port number` }));
		});
	// a Google sign-in names its mailbox: the address is filled from it at the callback
	const address =
		method === 'google'
			? ''
			: (yield* field(input, 'address', 'The email address', EMAIL)).toLowerCase();
	const quiet = get('quietHours') === null ? 24 : Number(get('quietHours'));
	if (!Number.isFinite(quiet) || quiet <= 0 || quiet > 720)
		return yield* Effect.fail(
			new PairingInvalid({ message: 'The delivery window is a number of hours (up to 720)' })
		);
	const authServer = get('authServer');
	const common = {
		address,
		fromName: get('fromName'),
		folder: get('folder') ?? 'INBOX',
		tracking: !personal && get('tracking') === 'on',
		quietHours: quiet,
		pixelKey,
		...(authServer === null ? {} : { authServer: authServer.toLowerCase() })
	};
	if (method === 'password') {
		const base = {
			...common,
			method,
			user: get('username') ?? address,
			password: yield* field(input, 'password', 'The password'),
			imap: {
				host: yield* field(input, 'imapHost', 'The IMAP server'),
				port: yield* port('imapPort', 993, 'The IMAP port')
			}
		};
		return personal
			? base
			: {
					...base,
					smtp: {
						host: yield* field(input, 'smtpHost', 'The SMTP server'),
						port: yield* port('smtpPort', 587, 'The SMTP port')
					}
				};
	}
	if (known === undefined)
		return yield* Effect.fail(
			new PairingInvalid({ message: 'The sign-in method has no mail servers' })
		);
	if (method === 'google')
		return personal
			? { ...common, method, user: address, imap: known.imap }
			: { ...common, method, user: address, imap: known.imap, smtp: known.smtp };
	const oauth = {
		clientId: yield* field(input, 'clientId', 'The client ID'),
		clientSecret: yield* field(input, 'clientSecret', 'The client secret'),
		tenant: yield* field(input, 'tenant', 'The directory (tenant) ID', /^[\w.-]+$/)
	};
	return personal
		? { ...common, method, user: address, imap: known.imap, oauth }
		: { ...common, method, user: address, imap: known.imap, smtp: known.smtp, oauth };
});

const UserInfo = Schema.Struct({ email: Schema.NonEmptyString });
/** The address a Google sign-in is for (its `openid email` scopes). */
const signedIn = (access: string) =>
	HttpClient.execute(
		HttpClientRequest.get('https://openidconnect.googleapis.com/v1/userinfo').pipe(
			HttpClientRequest.bearerToken(access),
			HttpClientRequest.acceptJson
		)
	).pipe(
		Effect.flatMap(HttpClientResponse.schemaBodyJson(UserInfo)),
		Effect.map((info) => info.email.toLowerCase()),
		Effect.mapError(
			() => new ProviderUnavailable({ message: 'Google did not say which mailbox signed in' })
		)
	);

const provider = (method: Method, options: MailboxOptions): ProviderDef => {
	const metadata = METHODS[method],
		known = method === 'password' ? undefined : (options.servers?.[method] ?? KNOWN[method]);
	return {
		_tag: 'ProviderDef',
		driver: 'email',
		personal: true,
		import_start: { kind: 'timestamp', precision: 'second' },
		id: metadata.id,
		name: metadata.name,
		icon: metadata.icon,
		description: t('Sync messages from your inbox', '同步收件箱中的消息'),
		label: metadata.label,
		setup: metadata.setup,
		describe: mailbox_description(method),
		...(method === 'google' ? { oauth: 'google' as const } : {}),
		test: {},
		open: (ctx) => open(ctx, method, metadata.id, known, options)
	};
};

const open = Effect.fn('Mailbox.open')(function* (
	ctx: DriverOpen,
	method: Method,
	id: string,
	known: { imap: Server; smtp: Server } | undefined,
	options: MailboxOptions
) {
	const net: MailNet = { tcp: ctx.tcp, plain: options.plain === true },
		personal = ctx.personal;
	const stored = yield* hostCall('read mailbox credentials', () => ctx.credentials.load());
	type PendingPairing = {
		readonly state: string;
		readonly verifier: string;
		readonly url: string;
		readonly draft: Mailbox;
		readonly at: number;
	};
	type Phase =
		| { readonly state: 'unpaired' }
		| { readonly state: 'pairing'; readonly pending: PendingPairing; readonly box: Mailbox | null }
		| { readonly state: 'connecting'; readonly box: Mailbox }
		| { readonly state: 'connected'; readonly box: Mailbox }
		| { readonly state: 'reconnecting'; readonly box: Mailbox; readonly detail: string }
		| { readonly state: 'error'; readonly error: string; readonly box: Mailbox | null };
	const initialBox = Option.getOrNull(Schema.decodeUnknownOption(Mailbox)(stored.get('credential')));
	let phase: Phase =
		initialBox === null ? { state: 'unpaired' } : { state: 'connecting', box: initialBox };
	const currentBox = (): Mailbox | null => ('box' in phase ? phase.box : null);
	let tokens = Option.getOrNull(Schema.decodeUnknownOption(Tokens)(stored.get('token')));
	let cursor = Option.getOrNull(Schema.decodeUnknownOption(Cursor)(stored.get('state')));
	let reconciling: Reconcile | null = null;
	const supervisor = yield* FiberHandle.make<void>();
	const completion = yield* callbackCompletion;
	/** The OAuth client a mailbox signs in with: Microsoft's is the operator's app, Google's the host's (or the definition's). */
	const clientOf = (mailbox: Mailbox) =>
		Effect.gen(function* () {
			const client =
				mailbox.method === 'microsoft'
					? { id: mailbox.oauth.clientId, secret: mailbox.oauth.clientSecret }
					: mailbox.method === 'google'
						? yield* hostCall('read Google OAuth client', () => ctx.oauth_client('google'))
						: undefined;
			return yield* client === undefined
				? Effect.fail(
						new ProviderUnavailable({ message: 'This host has no sign-in for the mailbox' })
					)
				: Effect.succeed(client);
		});
	const domainOf = (mailbox: Mailbox) =>
		mailbox.address.slice(mailbox.address.lastIndexOf('@') + 1);
	const midOf = (mailbox: Mailbox, local: string) => `<${local}@${domainOf(mailbox)}>`;
	const macOf = (mailbox: Mailbox, local: string) =>
		createHmac('sha256', mailbox.pixelKey).update(local).digest('base64url').slice(0, 22);
	const need = (): Effect.Effect<Mailbox, ProviderRefused> => {
		const box = currentBox();
		return box === null
			? Effect.fail(
					new ProviderRefused({
						message: 'this email integration is not connected',
						permanent: true
					})
				)
			: Effect.succeed(box);
	};
	const needSendable = () =>
		need().pipe(
			Effect.flatMap((box) =>
				canSend(box)
					? Effect.succeed(box)
					: Effect.fail(
							new ProviderRefused({
								message: 'This mailbox only synchronizes messages.',
								permanent: true
							})
						)
			)
		);
	const report = () =>
		Effect.gen(function* () {
			let status: LinkStatus;
			switch (phase.state) {
				case 'unpaired':
					status = { state: 'unpaired' };
					break;
				case 'pairing': {
					const value = phase.pending.url;
					yield* Effect.sync(() =>
						ctx.pairing({ kind: 'oauth', value, label: METHODS[method].signIn })
					);
					status = { state: 'pairing' };
					break;
				}
				case 'error':
					status = { state: 'error', error: phase.error };
					break;
				case 'connecting':
					status = { state: 'connecting', account: phase.box.address };
					break;
				case 'reconnecting':
					status = { state: 'reconnecting', account: phase.box.address, detail: phase.detail };
					break;
				case 'connected':
					status = {
						state: 'connected',
						account: phase.box.address,
						about: {
							address: phase.box.address,
							server: canSend(phase.box)
								? `${phase.box.imap.host} · ${phase.box.smtp.host}`
								: phase.box.imap.host,
							folder: phase.box.folder,
							openTracking: phase.box.tracking ? 'on' : 'off'
						}
					};
					break;
			}
			yield* hostCall('report mailbox status', () => ctx.status(status));
		});
	const makeHolder = (mailbox: Mailbox, initial: Tokens | null, persist: boolean) =>
		tokenHolder(
			appOf(mailbox, personal),
			() => clientOf(mailbox),
			initial,
			(next) =>
				persist
					? hostCall('store mailbox token', () =>
							ctx.credentials.write(new Map([['token', next]]))
						).pipe(
							Effect.tap(() =>
								Effect.sync(() => {
									tokens = next;
								})
							)
						)
					: Effect.void
		);
	type Holder = Effect.Success<ReturnType<typeof tokenHolder>>;
	let holder: Holder | null =
		initialBox === null || initialBox.method === 'password'
			? null
			: yield* makeHolder(initialBox, tokens, true);
	const login = Effect.fn('Mailbox.login')(function* (
		mailbox: Mailbox,
		draft?: Tokens | null
	): Effect.fn.Return<Login, ProviderFailure> {
		if (mailbox.method === 'password') return { user: mailbox.user, pass: mailbox.password };
		const active =
			draft === undefined && mailbox === currentBox() && holder !== null
				? holder
				: yield* makeHolder(mailbox, draft ?? null, false);
		return { user: mailbox.user, accessToken: (yield* withFetch(ctx, active.get())).access };
	});
	const verify = (mailbox: Mailbox, token: Tokens | null) =>
		Effect.scoped(
			Effect.gen(function* () {
				const auth = yield* login(mailbox, token),
					client = yield* imap(mailbox, auth, net);
				yield* mailCall(`IMAP ${mailbox.imap.host}`, () => client.connect()).pipe(
					Effect.onInterrupt(() => Effect.sync(() => client.close()))
				);
				yield* mailCall(`the mailbox has no folder "${mailbox.folder}"`, () =>
					client.mailboxOpen(mailbox.folder, { readOnly: true })
				);
				if (!personal) {
					if (!canSend(mailbox))
						return yield* Effect.fail(
							new ProviderRefused({
								message: 'This mailbox only synchronizes messages.',
								permanent: true
							})
						);
					const transport = yield* smtp(mailbox, auth, net);
					yield* mailCall(`SMTP ${mailbox.smtp.host}`, () => transport.verify());
				}
			})
		);
	const advance = (next: Cursor) =>
		hostCall('advance mailbox cursor', () =>
			ctx.credentials.write(new Map([['state', next]]))
		).pipe(
			Effect.tap(() =>
				Effect.sync(() => {
					cursor = next;
				})
			)
		);
	const after = ctx.import_start?.kind === 'since' ? ctx.import_start.at : undefined;
	// INTERNALDATE is the source checkpoint; Date headers and ingestion time cannot admit old history.
	const beforeImport = (receivedAt: string | undefined) =>
		after !== undefined && (receivedAt === undefined || Date.parse(receivedAt) < Date.parse(after));
	/** Every mail in the folder carries its direction; Fuselage's own SMTP sends dedupe at the engine via `outbound_ref`. */
	const wireOf = (
		mailbox: Mailbox,
		read: Extract<Read, { kind: 'mail' }>,
		at: string | undefined
	) => {
		const message = { ...read.message, ...(at === undefined ? {} : { source_at: at }) };
		return { ...message, direction: read.from === mailbox.address ? 'outbound' : 'inbound' };
	};
	const deliver = (
		mailbox: Mailbox,
		source: Uint8Array,
		local: string,
		receivedAt: string | undefined,
		recovered: { readonly history: boolean; readonly files: readonly Named[] | undefined }
	) =>
		Effect.gen(function* () {
			if (beforeImport(receivedAt)) return;
			const read = yield* readMail(
				source,
				domainOf(mailbox),
				midOf(mailbox, local),
				!personal,
				receivedAt,
				recovered.files,
				receiverOf(mailbox)
			);
			if (read.kind === 'report') {
				const at = new Date(yield* Clock.currentTimeMillis).toISOString();
				const deliveryReport: DeliveryReport =
					read.report.kind === 'bounced'
						? { ...read.report, at, provider: id }
						: read.report.kind === 'deferred'
							? { ...read.report, at, provider: id }
							: { ...read.report, at, provider: id };
				for (const provider_id of read.ids)
					yield* hostCall('store mail report', () =>
						ctx.emit({ kind: 'delivery', provider_id, report: deliveryReport })
					);
				return;
			}
			const message = wireOf(mailbox, read, receivedAt);
			yield* hostCall('store mailbox message', () =>
				ctx.emit({
					kind: 'messages',
					messages: [message],
					...(recovered.history ? { history: true as const } : {}),
					...(read.bins.length === 0 ? {} : { bins: read.bins })
				})
			);
			return { id: read.id, thread: read.thread };
		});
	const peek = (
		mailbox: Mailbox,
		source: Uint8Array,
		local: string,
		receivedAt: string | undefined,
		files: readonly Named[]
	) =>
		Effect.gen(function* () {
			if (beforeImport(receivedAt)) return null;
			const read = yield* readMail(
				source,
				domainOf(mailbox),
				midOf(mailbox, local),
				!personal,
				receivedAt,
				files,
				receiverOf(mailbox)
			);
			if (read.kind === 'report') return null;
			const message = wireOf(mailbox, read, receivedAt);
			return { id: read.id, thread: read.thread, message };
		});
	const start = () =>
		Effect.gen(function* () {
			const mailbox = currentBox();
			if (mailbox === null) return;
			yield* FiberHandle.run(
				supervisor,
				mailboxWatch({
					box: mailbox,
					net,
					personal,
					after,
					login: () => login(mailbox),
					cursor: () => cursor,
					advance,
					deliver: (source, fallback, receivedAt, recovered) =>
						deliver(mailbox, source, fallback, receivedAt, recovered),
					peek: (source, fallback, receivedAt, files) =>
						peek(mailbox, source, fallback, receivedAt, files),
					vanished: (id) =>
						hostCall('store mailbox delete', () =>
							ctx.emit({ kind: 'messages', messages: [{ id, deleted: true }] })
						),
					serve: (next) =>
						Effect.sync(() => {
							reconciling = next;
						}),
					connected: Effect.suspend(() => {
						phase = { state: 'connected', box: mailbox };
						return report();
					})
				}).pipe(
					Effect.tapError((error) =>
						Effect.suspend(() => {
							phase = { state: 'reconnecting', box: mailbox, detail: error.message };
							return report();
						})
					),
					Effect.retry({
						schedule: Schedule.min([
							Schedule.exponential('5 seconds'),
							Schedule.spaced('300 seconds')
						]),
						while: (error) =>
							error._tag !== 'OAuthRefused' &&
							error._tag !== 'LinkClosed' &&
							error._tag !== 'Fenced'
					}),
					Effect.catchTag('OAuthRefused', (error) =>
						Effect.suspend(() => {
							phase = {
								state: 'error',
								box: mailbox,
								error:
									method === 'password'
										? `The mail server refused the sign-in for ${mailbox.address} (${error.message}). Enter the current password and connect again.`
										: `The sign-in for ${mailbox.address} was revoked or has expired (${error.message}). Connect and sign in again.`
							};
							return report();
						})
					),
					Effect.tapCause(Effect.logWarning),
					Effect.ignore
				)
			);
		});
	const adopt = (mailbox: Mailbox, token: Tokens | null) =>
		Effect.gen(function* () {
			yield* FiberHandle.clear(supervisor);
			// Host persistence cannot be canceled; finish adoption before disconnect can wipe its keys.
			yield* Effect.gen(function* () {
				yield* hostCall('store mailbox pairing', () =>
					ctx.credentials.write(
						new Map<string, Json | null>([
							['credential', mailbox],
							['token', token],
							['state', null]
						])
					)
				);
				tokens = token;
				cursor = null;
				phase = { state: 'connecting', box: mailbox };
				holder = mailbox.method === 'password' ? null : yield* makeHolder(mailbox, token, true);
				yield* report();
			}).pipe(Effect.uninterruptible);
			yield* start();
		});
	const page = (status: number, text: string, close = false) =>
		new Response(
			`<!doctype html><meta charset="utf-8"><title>Norbital</title><p style="font:15px system-ui;margin:3rem auto;max-width:28rem">${escape(text)}</p>${close ? '<script>window.close()</script>' : ''}`,
			{
				status,
				headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
			}
		);
	const callback = (query: URLSearchParams) =>
		completion.run(
			query.get('state') ?? '',
			() => (phase.state === 'pairing' ? phase.pending : null),
			() =>
				page(
					400,
					"This sign-in is unknown or has expired. Start again from the integration's setup."
				),
			(pairing) =>
				Effect.gen(function* () {
					const existing = currentBox();
					phase = existing === null ? { state: 'unpaired' } : { state: 'connecting', box: existing };
					return yield* Effect.gen(function* () {
						const error = query.get('error');
						if (error !== null)
							return yield* Effect.fail(
								new OAuthRefused({
									message: `the sign-in was refused (${error})${query.get('error_description') === null ? '' : `: ${(query.get('error_description') ?? '').split('\n')[0]}`}`,
									revoked: false
								})
							);
						const token = yield* withFetch(
							ctx,
							grant(appOf(pairing.draft, personal), yield* clientOf(pairing.draft), {
								grant_type: 'authorization_code',
								code: query.get('code') ?? '',
								redirect_uri: ctx.redirect_url,
								code_verifier: pairing.verifier
							})
						);
						const draft =
							pairing.draft.method === 'google'
								? yield* withFetch(ctx, signedIn(token.access)).pipe(
										Effect.map((address) => ({ ...pairing.draft, address, user: address }))
									)
								: pairing.draft;
						yield* verify(draft, token);
						yield* adopt(draft, token);
						return page(200, `Connected as ${draft.address}. You can close this window.`, true);
					}).pipe(
						Effect.catch((error) =>
							Effect.gen(function* () {
								const message = `${error.message}. Check the app registration and connect again.`;
								phase = { state: 'error', error: message, box: currentBox() };
								yield* report();
								return page(400, `Not connected: ${message}`);
							}).pipe(Effect.uninterruptible)
						)
					);
				})
		);
	yield* report();
	if (currentBox() !== null) yield* start();
	return {
		pair: (input: Json) =>
			completion.reset(
				Effect.gen(function* () {
					const existing = currentBox();
					if (phase.state === 'pairing')
						phase =
							existing === null ? { state: 'unpaired' } : { state: 'connecting', box: existing };
					const draft = yield* mailboxOf(
						method,
						input,
						known,
						personal,
						yield* hostCall('read pairing state', () => ctx.state())
					);
					if (draft.method === 'password') {
						yield* verify(draft, null);
						yield* adopt(draft, null);
						return;
					}
					const pairing = attempt(yield* hostCall('read pairing state', () => ctx.state())),
						client = yield* clientOf(draft);
					phase = {
						state: 'pairing',
						box: currentBox(),
						pending: {
							state: pairing.state,
							verifier: pairing.verifier,
							at: yield* Clock.currentTimeMillis,
							draft,
							url: authorizeUrl(
								appOf(draft, personal),
								client.id,
								ctx.redirect_url,
								pairing.state,
								pairing.challenge,
								draft.address === '' ? undefined : draft.address
							)
						}
					};
					yield* report();
				})
			),
		unpair: () =>
			completion.reset(
				Effect.gen(function* () {
					yield* FiberHandle.clear(supervisor);
					const existing = currentBox();
					// the provider forgets the grant too (Microsoft has no per-token revocation; its tokens just go)
					if (existing !== null && existing.method !== 'password')
						yield* withFetch(ctx, revoke(appOf(existing, personal), tokens));
					phase = { state: 'unpaired' };
					tokens = null;
					cursor = null;
					holder = null;
				})
			),
		close: FiberHandle.clear(supervisor),
		reconcile: (thread: string, since: string) =>
			reconciling === null
				? Effect.fail(notConnected('the mailbox'))
				: reconciling(thread, since),
		send: (message: Json, files: readonly OutboundAttachment[] = []) =>
			Effect.gen(function* () {
				if (personal)
					return yield* Effect.fail(
						new ProviderRefused({
							message: 'This mailbox only synchronizes messages.',
							permanent: true
						})
					);
				const mailbox = yield* needSendable(),
					wire = yield* Schema.decodeUnknownEffect(Wire)(message).pipe(
						Effect.mapError(
							() => new ProviderRefused({ message: 'Invalid email message', permanent: true })
						)
					);
				const mid = midOf(mailbox, wire.id),
					html =
						wire.html !== undefined && mailbox.tracking
							? `${wire.html}<img src="${ctx.webhook_url}/open/${wire.id}.${macOf(mailbox, wire.id)}.gif" width="1" height="1" alt="" style="display:none">`
							: wire.html;
				yield* Effect.gen(function* () {
					const auth = yield* login(mailbox);
					yield* hostCall('store outbound mail reference', () =>
						ctx.emit({ kind: 'outbound_ref', message: wire.id, provider_id: mid })
					);
					yield* submit(
						mailbox,
						auth,
						net,
						{ ...wire, ...(html === undefined ? {} : { html }) },
						mid,
						{},
						files
					);
				}).pipe(
					Effect.tapError((error) =>
						error._tag !== 'OAuthRefused'
							? Effect.void
							: Effect.gen(function* () {
									phase = {
										state: 'error',
										box: mailbox,
										error: `The sign-in for ${mailbox.address} was revoked or has expired (${error.message}). Connect and sign in again.`
									};
									yield* FiberHandle.clear(supervisor);
									yield* report();
								})
					)
				);
				return { provider_id: mid, presume_after_ms: mailbox.quietHours * 3600000 };
			}),
		test: (_input: Json) =>
			Effect.scoped(
				Effect.gen(function* () {
					if (personal)
						return yield* Effect.fail(
							new ProviderRefused({
								message: 'This mailbox only synchronizes messages.',
								permanent: true
							})
						);
					const mailbox = yield* needSendable(),
						local = yield* hostCall('read pairing state', () => ctx.state()),
						mid = midOf(mailbox, local),
						auth = yield* login(mailbox);
					yield* submit(
						mailbox,
						auth,
						net,
						{
							id: local,
							to: [mailbox.address],
							subject: 'Norbital test message',
							text: 'This email integration is connected: sending and receiving both work.'
						},
						mid,
						{ 'X-Norbital-Test': local }
					);
					const client = yield* imap(mailbox, auth, net);
					yield* mailCall('IMAP test connect', () => client.connect()).pipe(
						Effect.onInterrupt(() => Effect.sync(() => client.close()))
					);
					const arrived = yield* Effect.gen(function* () {
						for (const folder of new Set([mailbox.folder, 'INBOX'])) {
							yield* mailCall('IMAP test folder', () =>
								client.mailboxOpen(folder, { readOnly: true })
							);
							const hits = yield* mailCall('IMAP test lookup', () =>
								client.search({ header: { 'message-id': mid } }, { uid: true })
							);
							if (Array.isArray(hits) && hits.length > 0) return true;
						}
						return false;
					}).pipe(
						Effect.repeat({ schedule: Schedule.spaced('3 seconds'), until: (found) => found }),
						Effect.timeoutOption('60 seconds')
					);
					if (Option.isNone(arrived))
						return yield* Effect.fail(
							new ProviderUnavailable({
								message: `The test message was sent but did not arrive in "${mailbox.folder}": check the folder and any mail rules that move it.`
							})
						);
				})
			),
		webhook: (request: Request) =>
			Effect.gen(function* () {
				const url = new URL(request.url),
					base = new URL(ctx.webhook_url).pathname,
					rest = url.pathname.startsWith(base) ? url.pathname.slice(base.length) : '';
				if (request.method === 'GET' && url.pathname.endsWith(OAUTH_CALLBACK))
					return yield* callback(url.searchParams);
				const hit = /^\/open\/([\w-]{1,64})\.([\w-]{22})\.gif$/.exec(rest);
				if (request.method === 'GET' && hit !== null) {
					const mailbox = currentBox(),
						local = hit[1],
						mac = hit[2];
					if (
						mailbox !== null &&
						mailbox.tracking &&
						local !== undefined &&
						mac !== undefined &&
						same(mac, macOf(mailbox, local))
					) {
						const at = new Date(yield* Clock.currentTimeMillis).toISOString();
						yield* hostCall('store open report', () =>
							ctx.emit({
								kind: 'delivery',
								provider_id: midOf(mailbox, local),
								report: { kind: 'opened', at, provider: id, approximate: true }
							})
						).pipe(Effect.tapCause(Effect.logWarning), Effect.ignore);
					}
					return new Response(PIXEL, {
						headers: { 'content-type': 'image/gif', 'cache-control': 'no-store, private' }
					});
				}
				return new Response(null, { status: 404 });
			})
	};
});

export function mailbox(options: MailboxOptions = {}): readonly ProviderDef[] {
	return (['google', 'microsoft', 'password'] as const).map((method) => provider(method, options));
}
