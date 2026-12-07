import { Effect, Option, Schema } from 'effect';
import type { DriverOpen, TcpSocket } from '@norbital-ai/host-api';
import { OAuthRefused, ProviderRefused, ProviderUnavailable } from '../errors.ts';
import { codeOf } from './reports.ts';

export type Method = 'password' | 'microsoft' | 'google';
/** How a mailbox reaches its servers: the host's TCP/TLS port, and whether TLS is off (the tests' fake servers). */
export type MailNet = {
	readonly tcp: DriverOpen['tcp'];
	readonly plain: boolean;
};
/** A port connection as the web streams socket imapflow's streams transport drives. */
export const streamsSocket = (connecting: Promise<TcpSocket>) => ({
	connecting,
	opened: connecting.then((socket) => ({ readable: socket.readable, writable: socket.writable })),
	close: () =>
		Effect.runPromise(
			Effect.tryPromise({
				try: () => connecting,
				catch: (error) => error
			}).pipe(
				Effect.tapError((error) =>
					Effect.logWarning('[providers] IMAP socket close skipped (connect failed)', error)
				),
				Effect.flatMap((socket) =>
					Effect.tryPromise({
						try: () => socket.close(),
						catch: (error) => error
					}).pipe(
						Effect.tapError((error) =>
							Effect.logWarning('[providers] IMAP socket close failed', error)
						)
					)
				),
				Effect.ignore
			)
		)
});
export const Server = Schema.Struct({ host: Schema.NonEmptyString, port: Schema.Number });
export type Server = typeof Server.Type;
const baseFields = {
	address: Schema.NonEmptyString,
	user: Schema.NonEmptyString,
	fromName: Schema.NullOr(Schema.String),
	folder: Schema.NonEmptyString,
	tracking: Schema.Boolean,
	quietHours: Schema.Number,
	imap: Server,
	/** The server name in this mailbox's `Authentication-Results`, where its host is none Norbital knows. */
	authServer: Schema.optionalKey(Schema.NonEmptyString),
	pixelKey: Schema.NonEmptyString
};
const OAuth = Schema.Struct({
	clientId: Schema.NonEmptyString,
	clientSecret: Schema.NonEmptyString,
	tenant: Schema.optionalKey(Schema.String)
});
const AuthVariants = [
	{ method: Schema.Literal('password'), password: Schema.NonEmptyString },
	{ method: Schema.Literal('microsoft'), oauth: OAuth },
	// Google signs in with the host's OAuth client (`DriverOpen.oauth_client`), so the mailbox keeps none
	{ method: Schema.Literal('google') }
] as const;
/** A send+receive mailbox (always carries an SMTP server). */
export const FullMailbox = Schema.Union([
	Schema.Struct({ ...baseFields, smtp: Server, ...AuthVariants[0] }),
	Schema.Struct({ ...baseFields, smtp: Server, ...AuthVariants[1] }),
	Schema.Struct({ ...baseFields, smtp: Server, ...AuthVariants[2] })
]);
export type FullMailbox = typeof FullMailbox.Type;
/** A sync-only (personal) mailbox with IMAP only and no SMTP server. */
export const SyncOnlyMailbox = Schema.Union([
	Schema.Struct({ ...baseFields, smtp: Schema.optionalKey(Schema.Never), ...AuthVariants[0] }),
	Schema.Struct({ ...baseFields, smtp: Schema.optionalKey(Schema.Never), ...AuthVariants[1] }),
	Schema.Struct({ ...baseFields, smtp: Schema.optionalKey(Schema.Never), ...AuthVariants[2] })
]);
export type SyncOnlyMailbox = typeof SyncOnlyMailbox.Type;
export const Mailbox = Schema.Union([FullMailbox, SyncOnlyMailbox]);
export type Mailbox = typeof Mailbox.Type;
export const canSend = (box: Mailbox): box is FullMailbox => box.smtp !== undefined;
export const Cursor = Schema.Struct({
	validity: Schema.String,
	uid: Schema.Number,
	backfill: Schema.optionalKey(Schema.Number),
	after: Schema.optionalKey(Schema.String),
	/** When this view of the folder began: a pairing or a new UIDVALIDITY. Older ids may not match it. */
	began: Schema.optionalKey(Schema.String)
});
export type Cursor = typeof Cursor.Type;
export const Wire = Schema.Struct({
	id: Schema.NonEmptyString,
	to: Schema.Array(Schema.String),
	cc: Schema.optionalKey(Schema.Array(Schema.String)),
	bcc: Schema.optionalKey(Schema.Array(Schema.String)),
	subject: Schema.String,
	text: Schema.optionalKey(Schema.String),
	html: Schema.optionalKey(Schema.String),
	reply_to: Schema.optionalKey(Schema.String),
	references: Schema.optionalKey(Schema.Array(Schema.String))
});
export type Wire = typeof Wire.Type;
export type Login =
	| { readonly user: string; readonly pass: string }
	| { readonly user: string; readonly accessToken: string };

const Failure = Schema.Struct({
	authenticationFailed: Schema.optionalKey(Schema.Boolean),
	code: Schema.optionalKey(Schema.String),
	responseCode: Schema.optionalKey(Schema.Number),
	response: Schema.optionalKey(Schema.String)
});
const decodeFailure = Schema.decodeUnknownOption(Failure);
export const serverFailure = (operation: string) => (cause: unknown) => {
	const decoded = decodeFailure(cause),
		reason = cause instanceof Error ? cause.message : 'mail server request failed';
	if (Option.isSome(decoded)) {
		const value = decoded.value;
		if (value.authenticationFailed || value.code === 'EAUTH')
			return new OAuthRefused({ message: `${operation}: ${reason}`, revoked: true });
		if (value.responseCode !== undefined && value.responseCode >= 400)
			return new ProviderRefused({
				message: `${operation}: ${value.response ?? reason}`,
				code: codeOf(value.response ?? reason) ?? String(value.responseCode),
				permanent: value.responseCode >= 500
			});
		if (value.code === 'EENVELOPE')
			return new ProviderRefused({ message: reason, permanent: true });
	}
	return new ProviderUnavailable({ message: `${operation}: ${reason}` });
};
export const mailCall = <A>(operation: string, call: () => Promise<A>) =>
	Effect.tryPromise({ try: call, catch: serverFailure(operation) });
