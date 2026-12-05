// Shared Twilio HTTP request helper and webhook signature for WhatsApp, SMS, and host messaging facilities.
import { createHmac } from 'node:crypto';
import type { Schema } from 'effect';
import { HttpClientRequest } from 'effect/http';
import { providerJson } from '../transport.ts';

/** One Twilio API call, basic-authenticated as the account (also the host messaging adapters' request). */
export type TwilioAccount = { readonly accountSid: string; readonly authToken: string };
export const twilio = <A>(
	account: TwilioAccount,
	schema: Schema.Decoder<A>,
	url: string,
	form?: { readonly [k: string]: string }
) => {
	const request = HttpClientRequest.make(form === undefined ? 'GET' : 'POST')(url, {
		headers: {
			authorization: `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}`
		}
	});
	return providerJson(
		'twilio',
		schema,
		form === undefined ? request : request.pipe(HttpClientRequest.bodyUrlParams(form))
	);
};

/** `X-Twilio-Signature`: base64 HMAC-SHA1 under the auth token over the URL and each form parameter's name and value, sorted by name. */
export const twilioSignature = (
	authToken: string,
	url: string,
	params: { readonly [k: string]: string }
): string =>
	createHmac('sha1', authToken)
		.update(
			url +
				Object.keys(params)
					.sort()
					.map((k) => k + params[k])
					.join('')
		)
		.digest('base64');
