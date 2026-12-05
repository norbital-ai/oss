import { createHash, createHmac } from 'node:crypto';

/** Credentials and signing region for AWS Signature Version 4 S3 requests. */
export type S3Credentials = Readonly<{
	/** S3 access key identifier. */
	readonly accessKeyId: string;
	/** S3 secret access key. */
	readonly secretAccessKey: string;
	/** Signing region (for example `'us-east-1'` or `'auto'` for Cloudflare R2). */
	readonly region: string;
}>;

/** Input to {@link sign_s3_v4} for signing an S3-compatible HTTP request or query-presigned URL. */
export type S3SignInput = Readonly<{
	/** Access key, secret key and region used to derive the SigV4 signing key. */
	readonly credentials: S3Credentials;
	/** HTTP verb (`GET`, `PUT`, `POST`, `DELETE`, `HEAD`). */
	readonly method: string;
	/** Target object or bucket URL; any existing search parameters are preserved and signed. */
	readonly url: URL | string;
	/** Additional query parameters merged onto `url` before canonical signing. */
	readonly query?: Readonly<Record<string, string>>;
	/** Additional outgoing HTTP headers to sign (lowercased automatically; `host` is derived from `url`). */
	readonly headers?: Readonly<Record<string, string>>;
	/** Raw request body bytes hashed with SHA-256; ignored when `payloadHash` is provided. */
	readonly body?: Uint8Array;
	/** Explicit `x-amz-content-sha256` digest or `'UNSIGNED-PAYLOAD'`; defaults to `'UNSIGNED-PAYLOAD'` when presigning or SHA-256 of `body` (empty bytes if omitted). */
	readonly payloadHash?: string;
	/** Signing instant as epoch milliseconds or a `Date`; defaults to `Date.now()`. */
	readonly now?: number | Date;
	/** When set, produces a query-presigned URL valid for this many seconds instead of an `Authorization` header. */
	readonly presign?: number;
}>;

/** Signed S3 request URL and outgoing HTTP headers (excluding `host`, which is signed automatically). */
export type S3SignedRequest = Readonly<{
	/** Final request URL with RFC 3986 canonical query parameters (and `X-Amz-Signature` when presigned). */
	readonly url: string;
	/** Outgoing request headers to send (including `authorization`, `x-amz-date` and `x-amz-content-sha256` for header-signed requests). */
	readonly headers: Readonly<Record<string, string>>;
}>;

const sha256Hex = (data: Uint8Array | string): string =>
	createHash('sha256').update(data).digest('hex');

const hmac = (key: Buffer | string, data: string): Buffer =>
	createHmac('sha256', key).update(data).digest();

const decodeXmlText = (value: string): string =>
	value
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&apos;', "'")
		.replaceAll('&amp;', '&');

/** Percent-encodes a string per RFC 3986 (also escaping `!'()*` left unencoded by `encodeURIComponent`, as required by AWS SigV4). */
export const rfc3986 = (value: string): string =>
	encodeURIComponent(value).replace(
		/[!'()*]/g,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
	);

/** Signs an S3-compatible HTTP request using AWS Signature Version 4, supporting both header authentication and query-string presigned URLs (`presign`). */
export const sign_s3_v4 = (input: S3SignInput): S3SignedRequest => {
	const target = new URL(input.url);
	const instant = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now());
	const amzDate = instant.toISOString().replace(/[-:]|\.\d{3}/g, '');
	const day = amzDate.slice(0, 8);
	const { accessKeyId, secretAccessKey, region } = input.credentials;
	const scope = `${day}/${region}/s3/aws4_request`;
	const payloadHash =
		input.payloadHash ??
		(input.presign !== undefined ? 'UNSIGNED-PAYLOAD' : sha256Hex(input.body ?? new Uint8Array()));

	const outgoing: Record<string, string> = {};
	if (input.headers !== undefined) {
		for (const [name, value] of Object.entries(input.headers)) {
			const lower = name.toLowerCase();
			if (lower !== 'host') outgoing[lower] = value;
		}
	}
	if (input.presign === undefined) {
		outgoing['x-amz-content-sha256'] = payloadHash;
		outgoing['x-amz-date'] = amzDate;
	}

	const canonicalHeaders: Record<string, string> = { host: target.host, ...outgoing };
	const headerNames = Object.keys(canonicalHeaders).sort();
	const signedHeaders = headerNames.join(';');

	const params = new URLSearchParams(target.searchParams);
	if (input.query !== undefined) {
		for (const [name, value] of Object.entries(input.query)) params.set(name, value);
	}
	if (input.presign !== undefined) {
		params.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
		params.set('X-Amz-Credential', `${accessKeyId}/${scope}`);
		params.set('X-Amz-Date', amzDate);
		params.set('X-Amz-Expires', String(input.presign));
		params.set('X-Amz-SignedHeaders', signedHeaders);
	}

	const canonicalQuery = [...params]
		.map(([name, value]): readonly [string, string] => [rfc3986(name), rfc3986(value)])
		.sort(([leftKey, leftVal], [rightKey, rightVal]) =>
			leftKey < rightKey
				? -1
				: leftKey > rightKey
					? 1
					: leftVal < rightVal
						? -1
						: leftVal > rightVal
							? 1
							: 0
		)
		.map(([name, value]) => `${name}=${value}`)
		.join('&');

	const canonicalRequest = [
		input.method,
		target.pathname,
		canonicalQuery,
		headerNames.map((name) => `${name}:${(canonicalHeaders[name] ?? '').trim()}\n`).join(''),
		signedHeaders,
		payloadHash
	].join('\n');

	const signingKey = hmac(
		hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), 's3'),
		'aws4_request'
	);
	const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
	const signature = hmac(signingKey, stringToSign).toString('hex');

	if (input.presign !== undefined) {
		const signedQuery =
			canonicalQuery === ''
				? `X-Amz-Signature=${signature}`
				: `${canonicalQuery}&X-Amz-Signature=${signature}`;
		return {
			url: `${target.origin}${target.pathname}?${signedQuery}`,
			headers: outgoing
		};
	}

	return {
		url: `${target.origin}${target.pathname}${canonicalQuery === '' ? '' : `?${canonicalQuery}`}`,
		headers: {
			...outgoing,
			authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
		}
	};
};

/** Builds the S3 `CompleteMultipartUpload` XML payload for ordered part ETags (1-based part numbers). */
export const multipart_complete_xml = (etags: readonly string[]): string =>
	`<CompleteMultipartUpload>${etags
		.map(
			(etag, index) =>
				`<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</ETag></Part>`
		)
		.join('')}</CompleteMultipartUpload>`;

/** Extracts the decoded `<UploadId>` value from an S3 `InitiateMultipartUploadResult` XML response, or `undefined` when absent or empty. */
export const parse_upload_id = (xml: string): string | undefined => {
	const match = /<UploadId>([\s\S]*?)<\/UploadId>/.exec(xml)?.[1];
	return match === undefined || match.length === 0 ? undefined : decodeXmlText(match);
};
