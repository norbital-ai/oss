// What the engine signs and compares, against values its stored keys, webhooks and sessions already hold.
import * as node from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256, sha256_hex, to_hex } from '@norbital-ai/store';
import { macKey } from '../src/engine/access/rate.ts';
import { same_secret } from '../src/engine/crypto.ts';
import { verifySignature } from '../src/engine/integrations/webhook.ts';

describe('engine crypto', () => {
	it('sha256 is the native digest', () => {
		// every length around the 55/56/64-byte padding seams, then a few multi-block sizes
		for (const n of [...Array.from({ length: 130 }, (_, i) => i), 1000, 4095, 65536]) {
			const data = new Uint8Array(node.randomBytes(n));
			expect(sha256(data)).toEqual(new Uint8Array(node.createHash('sha256').update(data).digest()));
		}
		const text = 'grüße, 世界 🌍';
		expect(to_hex(sha256(text))).toBe(node.createHash('sha256').update(text).digest('hex'));
		// an API key as `sys_api_key.hash` holds it
		expect(sha256_hex(`nbk_0123456789ab_${'A'.repeat(43)}`)).toBe(
			'6362e2899dc217d8b3f97035917f0394a23c303851ba8e65753c8622e1e21600'
		);
	});

	it('an address keeps its bucket under a stored ip_mac', () => {
		const ipMac = Uint8Array.from({ length: 32 }, (_, i) => (i * 7) & 255);
		expect(macKey(ipMac, '203.0.113.9')).toBe('HrFDR8rJVk5nAW9cU-D14wH3P2wgnDhcrxQw4cq6ngM');
	});

	it('a secret matches only itself, whatever its length', () => {
		expect(same_secret('', '')).toBe(true);
		expect(same_secret('a2886b63', 'a2886b63')).toBe(true);
		expect(same_secret('a2886b63', 'a2886b64')).toBe(false);
		expect(same_secret('a2886b63', 'a2886b6')).toBe(false);
		// as many characters, not as many bytes
		expect(same_secret('é', 'e')).toBe(false);
	});

	it('a webhook signed before still verifies', () => {
		const now = 1_700_000_000_000,
			body = new TextEncoder().encode('{"a":1}');
		const verifies = (
			scheme: string,
			secret: string,
			headers: { readonly [name: string]: string },
			sent = body
		) => verifySignature(scheme, secret, { method: 'POST', headers, body: sent }, now);
		const slack = 'v0=12e9e5ad36dc8c34dedbf5274ccb918872601a88c677ee5b570407f96543ddb9';
		expect(
			verifies('slack', 'shh', {
				'x-slack-request-timestamp': '1700000000',
				'x-slack-signature': slack
			})
		).toBe(true);
		expect(
			verifies('slack', 'shh', {
				'x-slack-request-timestamp': '1700000000',
				'x-slack-signature': slack.slice(0, -1)
			})
		).toBe(false);
		expect(
			verifies('slack', 'shh!', {
				'x-slack-request-timestamp': '1700000000',
				'x-slack-signature': slack
			})
		).toBe(false);
		expect(
			verifies('stripe', 'shh', {
				'stripe-signature':
					't=1700000000,v1=be310eac0f84daf469d630347a950258de768b365563ab68f29f2f783473d547'
			})
		).toBe(true);
		const text = new TextEncoder().encode('grüße, 世界'),
			signature = 'e37df0c1bdb0cdacd62f4e12d3b6af21ca962b051a7a7465306a54e1dbd62342';
		expect(
			verifies('hmac-sha256', 'webhook secret', { 'x-signature': `sha256=${signature}` }, text)
		).toBe(true);
		expect(
			verifies('meta', 'webhook secret', { 'x-hub-signature-256': `sha256=${signature}` }, text)
		).toBe(true);
		// a key longer than a block, and base64 secrets of either alphabet
		expect(
			verifies(
				'hmac-sha256',
				'k'.repeat(100),
				{ 'x-signature': '8c1858bff6cf9cb73708b4b54f43bca6e1b8b4c3380760dc009001b265b64c6f' },
				new TextEncoder().encode('x')
			)
		).toBe(true);
		for (const [secret, sent] of [
			['whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'hVsFLpmw4Ib/Xm0eZLt3KqYBZdt0U8gdGeuz0EsGv78='],
			['-_-_AAEC', 'oli6Fg4Mh49I2dxUiuu87941OsjO22WakP4fyTO3Dgo=']
		] as const)
			expect(
				verifies('standard', secret, {
					'webhook-id': 'msg_1',
					'webhook-timestamp': '1700000000',
					'webhook-signature': `v1,${sent}`
				})
			).toBe(true);
	});
});
