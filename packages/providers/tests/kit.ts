// A host for one link, as fuselage's `integration_links` would be: a fake fetch that records every call and answers from a
// route table, the instance's credentials (each write recorded and applied), emitted events, reported statuses and pairings.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { Effect, FiberSet, Semaphore } from 'effect';
import { FirstSyncs, ProviderRuntime, type ProviderDef, type LinkDef } from '../src/abi.ts';
import type { DriverEvent, DriverOpen, LinkStatus } from '@norbital-ai/host-api';
import type { Json } from 'effect/Schema';

type OAuthClient = NonNullable<Awaited<ReturnType<DriverOpen['oauth_client']>>>;
type Pairing = NonNullable<Parameters<DriverOpen['pairing']>[0]>;

/** Cleartext TCP to this machine's fake servers only, as the host's port would carry it; no TLS. */
export const loopback_tcp: DriverOpen['tcp'] = {
	connect: (endpoint, signal) =>
		endpoint.tls || !['127.0.0.1', 'localhost'].includes(endpoint.host)
			? Promise.reject(new Error('The test port reaches this machine in cleartext only.'))
			: new Promise((resolve, reject) => {
					const socket = connect({ host: '127.0.0.1', port: endpoint.port, signal });
					socket.once('error', reject).once('connect', () => {
						socket.off('error', reject);
						const readable = new ReadableStream<Uint8Array>({
							start: (out) => {
								socket.on('data', (chunk: Buffer) => out.enqueue(chunk));
								socket.once('end', () => out.close());
								socket.once('error', (error) => out.error(error));
							},
							cancel: () => void socket.destroy()
						});
						// both sides by hand: Duplex.toWeb would also open an unread readable whose backpressure pauses the socket
						const writable = new WritableStream<Uint8Array>({
							write: (chunk) =>
								new Promise<void>((done, failed) =>
									socket.write(chunk, (error) => (error ? failed(error) : done()))
								),
							close: () => new Promise<void>((done) => socket.end(done))
						});
						resolve({
							readable,
							writable,
							close: async () => void socket.destroy(),
							start_tls: () => Promise.reject(new Error('The test port has no TLS.'))
						});
					});
				})
};

/** `form`: a multipart body as sent; `body` is then empty. */
export type Call = {
	url: string;
	method: string;
	headers: { [k: string]: string };
	body: string;
	form?: FormData;
};
export type Route = (call: Call) => Response | Promise<Response> | undefined;

export function fakeFetch(routes: Route[]): typeof fetch & { calls: Call[] } {
	const calls: Call[] = [];
	const f: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const headers: { [k: string]: string } = {};
		request.headers.forEach((v, k) => {
			headers[k] = v;
		});
		const form =
			request.headers.get('content-type')?.startsWith('multipart/form-data') === true
				? await request.formData()
				: undefined;
		const body = form === undefined ? await request.text() : '';
		const call = {
			url: request.url,
			method: request.method,
			headers,
			body,
			...(form === undefined ? {} : { form })
		};
		calls.push(call);
		for (const r of routes) {
			const got = await r(call);
			if (got !== undefined) return got;
		}
		return new Response('no route', { status: 599 });
	};
	return Object.assign(f, { calls });
}

export const HOOK = 'https://ws.example/acme/hooks/integration/desk';
/** The host's one OAuth callback; a state the kit mints names the instance, as fuselage's links manager's does. */
export const REDIRECT = 'https://ws.example/acme/hooks/oauth/callback';
export type HostOptions = {
	webhook_url?: string;
	redirect_url?: string;
	personal?: boolean;
	import_start?: DriverOpen['import_start'];
	definition?: DriverOpen['definition'];
	syncs?: DriverOpen['syncs'];
	configuration?: Json;
	secrets?: { readonly [name: string]: string };
	/** The host's own Google client, used where the definition names none. */
	google?: OAuthClient;
	/** The host's own GitHub client. */
	github?: OAuthClient;
	/** Before an event is recorded; a rejection is the engine refusing it. */
	emit?: (e: DriverEvent) => Promise<void>;
	/** Before a credential write lands; a rejection is the write refused (a fence). */
	write?: (changes: ReadonlyMap<string, Json | null>) => Promise<void>;
};
export type Host = {
	link: LinkDef;
	/** The instance's credentials now. */
	values: Map<string, Json>;
	writes: ReadonlyMap<string, Json | null>[];
	events: DriverEvent[];
	statuses: LinkStatus[];
	/** The last status the link reported. */
	status: LinkStatus | undefined;
	pairing: Pairing | null;
	controller: AbortController;
};

/** Opens `provider`'s link for the instance `desk` with `stored` credentials. */
export const host = Effect.fn('ProviderTest.host')(function* (
	provider: ProviderDef,
	f: typeof fetch,
	stored: { readonly [name: string]: Json } = {},
	o: HostOptions = {}
) {
	const values = new Map(Object.entries(stored)),
		writes: ReadonlyMap<string, Json | null>[] = [],
		events: DriverEvent[] = [],
		statuses: LinkStatus[] = [];
	const controller = new AbortController();
	const callbackRun = yield* FiberSet.makeRuntimePromise<never>();
	const firstSyncs = yield* Semaphore.make(2);
	let status: LinkStatus | undefined,
		pairing: Pairing | null = null;
	const definition: DriverOpen['definition'] = o.definition ?? {
		description: 'Desk',
		driver: provider.driver
	};
	const link = yield* provider
		.open({
			instance: 'desk',
			definition,
			syncs: o.syncs ?? [],
			personal: o.personal === true,
			...(o.import_start === undefined ? {} : { import_start: o.import_start }),
			configuration: o.configuration ?? {},
			webhook_url: o.webhook_url ?? HOOK,
			redirect_url: o.redirect_url ?? REDIRECT,
			state: async () => `${randomUUID()}.desk`,
			signal: controller.signal,
			fetch: f,
			tcp: loopback_tcp,
			// the definition's own client when both its secrets are set, else the host's
			oauth_client: async (vendor) => {
				const id =
						definition.oauth === undefined ? undefined : o.secrets?.[definition.oauth.client],
					secret =
						definition.oauth === undefined ? undefined : o.secrets?.[definition.oauth.secret];
				return id !== undefined && id !== '' && secret !== undefined && secret !== ''
					? { id, secret }
					: vendor === undefined
						? undefined
						: o[vendor];
			},
			credentials: {
				load: () => Promise.resolve(new Map(values)),
				write: async (changes) => {
					await o.write?.(changes);
					writes.push(new Map(changes));
					for (const [key, value] of changes)
						if (value === null) values.delete(key);
						else values.set(key, value);
				}
			},
			emit: async (event) => {
				await o.emit?.(event);
				events.push(event);
			},
			status: (next) => {
				statuses.push(next);
				status = next;
				return Promise.resolve();
			},
			pairing: (next) => {
				pairing = next;
			}
		})
		.pipe(
			Effect.provideService(ProviderRuntime, callbackRun),
			Effect.provideService(FirstSyncs, firstSyncs)
		);
	return {
		link,
		values,
		writes,
		events,
		statuses,
		controller,
		get status() {
			return status;
		},
		get pairing() {
			return pairing;
		}
	} satisfies Host;
});
/** A host's webhook route on loopback: what reaches `url` goes to `route.to`. */
export const hookServer = Effect.acquireRelease(
	Effect.promise(async () => {
		const route: { to?: (request: Request) => Promise<Response> } = {};
		const server = createServer(async (req, res) => {
			const chunks: Buffer[] = [];
			for await (const value of req) {
				const chunk: unknown = value;
				if (!Buffer.isBuffer(chunk)) throw new Error('The webhook body chunk is not a Buffer.');
				chunks.push(chunk);
			}
			const answer = await route.to?.(
				new Request('http://hook.test/', {
					method: 'POST',
					headers: Object.entries(req.headers).flatMap(([name, value]): [string, string][] =>
						typeof value === 'string' ? [[name, value]] : []
					),
					body: Buffer.concat(chunks)
				})
			);
			res.writeHead(answer?.status ?? 500).end();
		});
		await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
		const address = server.address();
		if (address === null || typeof address === 'string')
			throw new Error('The webhook server has no TCP address.');
		const { port } = address;
		return { server, route, url: `http://127.0.0.1:${port}/` };
	}),
	({ server }) => Effect.promise(() => new Promise((closed) => server.close(closed)))
);
export const json = (v: unknown, status = 200) => Response.json(v, { status });
export const signal = () => AbortSignal.timeout(5_000);
/** A fixture must actually provide the value or capability an assertion uses. */
export const required = <A>(value: A | null | undefined): A => {
	if (value === null || value === undefined)
		throw new Error('A required fixture value is missing.');
	return value;
};
/** The authorize URL an OAuth pairing published. */
export const oauthUrl = (h: Host): URL => {
	const pairing = required(h.pairing);
	if (pairing.kind !== 'oauth') throw new Error(`Expected oauth pairing, got ${pairing.kind}.`);
	return new URL(pairing.value);
};
/** Turns the event loop until `ok` holds, reading no clock; a mechanism that never gets there fails by the test's timeout. */
export const until = (ok: () => boolean) =>
	Effect.gen(function* () {
		while (!ok())
			yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
	});
/** The messages an event carries (`[]` for any other event). */
export const messagesOf = (
	events: readonly DriverEvent[]
): Extract<DriverEvent, { kind: 'messages' }>['messages'][number][] =>
	events.flatMap((e) => (e.kind === 'messages' ? e.messages : []));
/** A file fuselage read for a send; `url` answers a signed link unless `link` is `null` (a host that serves none). */
export const file = (
	name: string,
	mime: string,
	text: string,
	link: string | null = `https://host.example/files/${name}?sig=x`
) => ({
	id: `f-${name}`,
	name,
	mime,
	bytes: new TextEncoder().encode(text),
	url: async () => {
		if (link === null) throw new Error('local files have no direct URL');
		return link;
	}
});
