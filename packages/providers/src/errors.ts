// What a provider fails with: one tag per way it fails, each a decoded value. `to_drivers` (abi.ts) hands them across
// the driver ABI in the shape the engine reads: a refusal as the engine's `SendRefused`, any other as itself (an
// `Error` named by its tag).
import { Schema } from 'effect';
import type { FacilityFailure, Fenced } from '@norbital-ai/host-api';
import { classifyDeliveryFailure, parseRetryAfterMs } from './chat/delivery.kernel.ts';

/**
 * The provider's API refused: `permanent` (a 4xx other than 429) fails a send at once, otherwise fuselage retries it.
 * `code` is the provider's own error code, else the HTTP status.
 */
export class ProviderRefused extends Schema.TaggedError<ProviderRefused>()('ProviderRefused', {
	message: Schema.String,
	code: Schema.optional(Schema.String),
	permanent: Schema.Boolean
}) {}
/**
 * The provider could not be reached, or answered something that is not its result; worth retrying (after `retry_after_ms`,
 * when it said). A send is not: only a limit (a `status` of 429) proves that the provider took nothing (`abi.ts`).
 */
export class ProviderUnavailable extends Schema.TaggedError<ProviderUnavailable>()(
	'ProviderUnavailable',
	{
		message: Schema.String,
		status: Schema.optional(Schema.Number),
		retry_after_ms: Schema.optional(Schema.Number)
	}
) {}
/** The token endpoint refused: `revoked` when only a new sign-in helps (`invalid_grant`). */
export class OAuthRefused extends Schema.TaggedError<OAuthRefused>()('OAuthRefused', {
	message: Schema.String,
	revoked: Schema.Boolean
}) {}
/** The operator's setup input does not do (a missing or malformed field); the shell shows `message` verbatim. */
export class PairingInvalid extends Schema.TaggedError<PairingInvalid>()('PairingInvalid', {
	message: Schema.String
}) {}
/** The link closed (replaced, unpaired) under a call. */
export class LinkClosed extends Schema.TaggedError<LinkClosed>()('LinkClosed', {
	message: Schema.String
}) {}

export type ProviderFailure =
	| ProviderRefused
	| ProviderUnavailable
	| OAuthRefused
	| PairingInvalid
	| LinkClosed
	| FacilityFailure
	| Fenced;

/** A `Retry-After` header's delay in seconds as milliseconds; absent, zero or a date gives none. */
export const retry_after_ms = (header: string | null | undefined): number | undefined =>
	parseRetryAfterMs(header);
/** The connection a call needs is not open (never paired, or closed): the provider was not asked, so a send may repeat. */
export const notConnected = (what: string): ProviderRefused =>
	new ProviderRefused({ message: `${what} is not connected`, permanent: false });

/** A provider API's failed answer: a 4xx other than 429 refuses for good; anything else is unavailable. */
export const answerFailure = (
	message: string,
	status: number,
	code?: string,
	retry_after_ms?: number
): ProviderRefused | ProviderUnavailable => {
	const classified = classifyDeliveryFailure(status, retry_after_ms);
	return classified.permanent
		? new ProviderRefused({ message, code: code ?? String(status), permanent: true })
		: new ProviderUnavailable({ message, status, retry_after_ms: classified.retryAfterMs });
};
