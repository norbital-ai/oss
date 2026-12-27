// What a connection keeps of itself on its own row (`sys_integration.status`): the host's link and the syncs write it, and
// every body, page and script reads it. Its one word is the row's `state`.
import { Schema } from 'effect';

/** A sync's health as its `read` reports it, and a connection's as its syncs leave it: `attention` says what stands in the way. */
export const Health = Schema.Struct({
	state: Schema.Literals(['ready', 'attention']),
	code: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String)
});
export type Health = typeof Health.Type;

/**
 * How a connection stands, in one word: `connected` is live; `error` and `unpaired` (no account linked) wait for a person;
 * `paused` was switched off.
 */
export const ConnectionState = Schema.Literals(['connected', 'error', 'unpaired', 'paused']);
export type ConnectionState = typeof ConnectionState.Type;

const Words = Schema.optionalKey(Schema.NullOr(Schema.String));
/**
 * The details behind a connection's `state`: its account and what went wrong, and how its syncs do. `failing` names each
 * sync that fails and since when; `observed` when each (`'<model>.sync.<sync>'`) last read its source to the end.
 */
export const ConnectionStatus = Schema.Struct({
	state: Schema.optionalKey(Schema.Literals(['connected', 'unpaired', 'error'])),
	/** When the link came to that state. */
	since: Schema.optionalKey(Schema.String),
	/** The account it is signed in to, as its provider names it. */
	account: Words,
	code: Words,
	error: Words,
	last_disconnect: Schema.optionalKey(Schema.Json),
	/** Whether its provider sends a message once however often it is asked to. */
	idempotent_sends: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	health: Schema.optionalKey(Health),
	failing: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	observed: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
});
export type ConnectionStatus = typeof ConnectionStatus.Type;
