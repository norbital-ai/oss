// fuselage-server's example untethered host: its OWN adapters composed into one `Facilities` record and the
// `serving` parts around it, from typed settings. The example `norbital.host.ts` (`../example/`) reads those settings
// from its environment; nothing here reads env. Nothing is guessed: an unconfigured member is `off`, and `activate`'s
// needs check refuses a bundle that needs it.
import {
	Effect,
	FiberSet,
	FileSystem,
	Option,
	PlatformError,
	Result,
	Schema,
	Scope
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import { HttpClient } from 'effect/http';
import { ai_modality_refusals, models, type ModelCatalogue } from '@norbital-ai/providers/openrouter';
import { to_drivers } from '@norbital-ai/providers';
import {
	type Challenge,
	document_converter,
	document_ingester,
	file_transformer,
	type Facilities,
	FacilityFailure,
	type FilesPort,
	type IngestFile,
	type LogRow,
	off,
	Port,
	type Serving
} from '@norbital-ai/host-api';
import { http_port, keys_port, tcp_port } from '@norbital-ai/host-api/node';
import { local_audit } from './audit/index.ts';
import { local_files } from './files.ts';
import { drivers } from '@norbital-ai/providers';
import { messaging } from './mail.ts';
import { nominatim, openAi, openAiEmbed, s3Files } from './ports.ts';
import { apns, push } from '@norbital-ai/providers';
import { webSearch } from './search.ts';
import { publicWeb } from '@norbital-ai/host-api/node';
import { chromium_render } from './render.ts';

/** Per-facility provider configurations: each arm carries only the fields that facility requires. */
export type Sys1Provider =
	| {
			readonly provider: 'decisions' | 'openai-decisions';
			readonly endpoint: string;
			readonly credential: string;
	  }
	| { readonly provider: 'openai'; readonly endpoint: string; readonly credential?: string };
export type OpenAiProvider = {
	readonly provider: 'openai';
	readonly endpoint: string;
	readonly credential?: string;
};
export type FacilityProviders = {
	readonly AI_SYS_1?: Sys1Provider;
	readonly AI_SYS_2?: OpenAiProvider;
	readonly AI_EMBED?: OpenAiProvider;
	readonly GEO?: { readonly provider: 'nominatim'; readonly endpoint: string };
	readonly CONVERT?: {
		readonly provider: 'norbital';
		readonly endpoint: string;
		readonly credential: string;
	};
	readonly WEB?: { readonly provider: 'public' };
	readonly SEARCH?: {
		readonly provider: 'deepseek';
		readonly endpoint: string;
		readonly credential: string;
	};
};
export type Facility = keyof FacilityProviders;
/**
 * The host's transactional messaging, every part explicit: `email` is mandatory (`resend`, or `log`: each message is a
 * log line); `phone` is `twilio`, `log` (codes printed to the log) or absent (off).
 */
type Transactional = {
	email: { provider: 'resend'; key: string; from: string } | { provider: 'log' };
	phone: { provider: 'twilio'; account_sid: string; auth_token: string } | { provider: 'log' } | null;
};
export type AiModel = string | { model: string; inputs?: number; tokens?: number };
/** What this host is configured with. */
export type HostSettings = {
	/** The workspace's public origin: webhook URLs and the OAuth callback are under it. */
	public_url: string;
	/** Separate durable audit database directory; retained across process and artifact restarts. */
	audit_dir: string;
	files:
		{ provider: 'local'; root: string } | { provider: 's3'; endpoint: string; credential: string };
	/** Seals the tenant's secrets. */
	master_key: Buffer;
	/** Host Google app shared by Gmail and Calendar where the workspace declares none of its own. */
	google_oauth: { id: string; secret: string } | null;
	/** Host GitHub App (or OAuth App) that signs in to GitHub's MCP server, which registers no client by itself. */
	github_oauth?: { id: string; secret: string };
	transactional: Transactional;
	providers: FacilityProviders;
	/**
	 * The AI facility: `sys1` the sys_1 model id (`openai`: a structured-output chat model; `decisions`:
	 * OpenRouter's Decisions API; `openai-decisions`: OpenAI's native Decisions API).
	 * `sys2` maps model classes to model ids; `embed` maps embedding names to models.
	 */
	ai: {
		sys1: string | null;
		sys2: { readonly [modelClass: string]: string };
		embed: { readonly [embedding: string]: AiModel };
	};
	vapid: { public_key: string; private_key: string } | null;
	/** Each Apple team's provider-token key (its id and `.p8` PEM), by team id; `{}` sends no APNs. */
	apns: import('@norbital-ai/providers').ApnsKeys;
	turnstile: { site_key: string; secret: string } | null;
	/** `production`, `staging`, `development`, …: every other than production shows the shell's badge. */
	environment: string | null;
	/** `ctx.convert.record`'s browser: headless Chromium launched here (`cdp: null`) or the one at a CDP endpoint; `null`, off. */
	render: { cdp: string | null } | null;
};

const decodeTurnstileAnswer = Schema.decodeUnknownOption(
	Schema.Struct({ success: Schema.Boolean })
);

/** Cloudflare Turnstile's siteverify: this host's challenge facility. */
const cloudflare = (site_key: string, secret: string): Challenge => ({
	site_key,
	verify: async (token, ip, signal) => {
		const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
			method: 'POST',
			body: new URLSearchParams({ secret, response: token, remoteip: ip }),
			signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])
		});
		const answer = decodeTurnstileAnswer(await response.json());
		return Option.isSome(answer) && answer.value.success;
	}
});
const RANK = { info: 0, warn: 1, error: 2 } as const;
const LOG_CAPACITY = 10_000;
/** The runtime log in this process's memory (the last 10,000 events), each also one line through `log`. */
// ponytail: memory only, gone with the process; a durable store is the next host's
const memoryLog = (log: (line: string) => void): Facilities['logs']['runtime'] => {
	const ring: (LogRow | undefined)[] = new Array(LOG_CAPACITY);
	let next = 0;
	return {
		write: (event) => {
			const index = next % LOG_CAPACITY;
			ring[index] = { ...event, id: String(++next).padStart(12, '0') };
			log(JSON.stringify(event));
		},
		query: async (q) => {
			const text = q.text?.toLowerCase();
			const limit = q.limit ?? 200;
			const count = Math.min(next, LOG_CAPACITY);
			const out: LogRow[] = [];
			for (let offset = 1; offset <= count && out.length < limit; offset++) {
				const row = ring[(next - offset) % LOG_CAPACITY];
				if (row === undefined) continue;
				if (
					(q.before === undefined || row.id < q.before) &&
					(q.after === undefined || row.id > q.after) &&
					(q.level === undefined || row.severity === q.level) &&
					(q.min === undefined || RANK[row.severity] >= RANK[q.min]) &&
					(q.run === undefined || row.run === q.run) &&
					(q.conversation === undefined || row.conversation === q.conversation) &&
					(q.since === undefined || row.at >= q.since) &&
					(q.until === undefined || row.at < q.until) &&
					(q.automation === undefined ||
						JSON.stringify(row.attributes).includes(JSON.stringify(q.automation))) &&
					(text === undefined ||
						`${row.event} ${JSON.stringify(row.attributes)}`.toLowerCase().includes(text))
				)
					out.push(row);
			}
			return out;
		}
	};
};
const PushBody = Schema.Struct({
	id: Schema.String,
	subscription: Schema.Struct({
		kind: Schema.Literals(['web', 'apns']),
		endpoint: Schema.String,
		keys: Schema.Json
	}),
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	path: Schema.String,
	link: Schema.NullOr(Schema.Struct({ model: Schema.String, id: Schema.String }))
});

/**
 * This host's facilities over `database` and the parts it serves around them, alive while the scope is. `database` is
 * the tenant database the caller opened; `pglite` names its directory, which the audit database must not share.
 */
export const host: (
	config: HostSettings,
	database: Facilities['storage']['database'],
	options: { readonly pglite?: string; readonly log: (line: string) => void }
) => Effect.Effect<
	{ facilities: Facilities; serving: Serving },
	FacilityFailure | PlatformError.PlatformError,
	Scope.Scope | HttpClient.HttpClient | SecureRandom.SecureRandom | FileSystem.FileSystem
> = Effect.fn('server.host')(function* (
	config: HostSettings,
	database: Facilities['storage']['database'],
	options: { readonly pglite?: string; readonly log: (line: string) => void }
) {
	const log = options.log;
	const sys1 = config.providers.AI_SYS_1,
		sys2 = config.providers.AI_SYS_2,
		embed = config.providers.AI_EMBED;
	if ((sys1 === undefined) !== (sys2 === undefined))
		return yield* Effect.fail(
			FacilityFailure.invalid('Configure both AI_SYS_1 and AI_SYS_2, or neither.')
		);
	const sys1Model = config.ai.sys1?.trim();
	if (sys1 !== undefined && sys2 !== undefined) {
		if (sys1Model === undefined || sys1Model === '')
			return yield* Effect.fail(
				FacilityFailure.invalid('AI_SYS_1 is configured without an ai.sys1 model id.')
			);
		if (Object.values(config.ai.sys2).length === 0)
			return yield* Effect.fail(
				FacilityFailure.invalid('AI_SYS_2 is configured without any ai.sys2 models.')
			);
	}
	// the sys_2 endpoint's listing: what members may pick, what each model costs and takes
	let listing: ModelCatalogue = {
		chat: [],
		embeddings: [],
		unread: true,
		cancellable: [],
		stoppable: new Set()
	};
	const listings = new Map<string, ModelCatalogue>();
	const priceRefusals: string[] = [];
	if (sys2 !== undefined) {
		listing = yield* models({ base_url: sys2.endpoint, api_key: sys2.credential });
		listings.set(sys2.endpoint, listing);
		const priced = new Set(
			listing.chat.flatMap((model) => (Number(model.pricing?.prompt) >= 0 ? [model.id] : []))
		);
		for (const id of new Set(Object.values(config.ai.sys2)))
			if (!priced.has(id))
				priceRefusals.push(
					`sys_2 model '${id}' has no listed price: its calls could not be charged to a budget`
				);
	}
	const modalityChecks = [
		...(sys2 === undefined
			? []
			: [
					{
						system: 'sys_2' as const,
						endpoint: { base_url: sys2.endpoint, api_key: sys2.credential },
						models: Object.values(config.ai.sys2)
					}
				]),
		...(embed === undefined
			? []
			: [
					{
						system: 'embed' as const,
						endpoint: { base_url: embed.endpoint, api_key: embed.credential },
						models: Object.values(config.ai.embed).map((model) =>
							typeof model === 'string' ? model : model.model
						)
					}
				])
	];
	if (modalityChecks.length > 0) {
		const refusals = [
			...(yield* ai_modality_refusals(modalityChecks, {
				tolerate_unread: false,
				listings
			})),
			...priceRefusals
		];
		if (refusals.length > 0)
			return yield* Effect.fail(FacilityFailure.invalid(refusals.join('\n')));
	}
	const runtime = yield* FiberSet.makeRuntimePromise<HttpClient.HttpClient>();
	const run = <A, E>(
		effect: Effect.Effect<A, E, HttpClient.HttpClient>,
		options?: { readonly signal?: AbortSignal | undefined }
	) => runtime(Effect.result(effect), options).then(Result.getOrThrow);
	// the durable audit database, never in the tenant's PGlite directory
	const fs = yield* FileSystem.FileSystem;
	yield* fs.makeDirectory(config.audit_dir, { recursive: true });
	const audit_dir = yield* fs.realPath(config.audit_dir);
	if (options.pglite !== undefined && audit_dir === (yield* fs.realPath(options.pglite)))
		return yield* Effect.fail(
			FacilityFailure.invalid('The audit database must be separate from the tenant database.')
		);
	const audit = yield* local_audit(audit_dir);
	const files =
		config.files.provider === 'local'
			? local_files(config.files.root)
			: yield* s3Files(config.files.endpoint, config.files.credential);
	const filesPort: FilesPort = {
		put: (bytes, meta, signal) => run(files.put(bytes, meta), { signal }),
		get: (key, max, signal) => run(files.get(key, max), { signal }),
		url: (key, expiresInS, signal) => run(files.url(key, expiresInS), { signal }),
		remove: (key, signal) => run(files.remove(key), { signal }),
		download: (url, signal) => run(files.download(url), { signal })
	};
	const messages = yield* messaging(config, run, log);
	const chat =
		sys1 === undefined || sys2 === undefined || sys1Model === undefined
			? { system1: off, system2: off }
			: yield* openAi(
					{ sys1, sys2 },
					{ sys1: sys1Model, sys2: config.ai.sys2 },
					Object.keys(config.ai.sys2),
					run,
					listing
				);
	const intelligence: Facilities['intelligence'] = {
		...chat,
		embed:
			embed === undefined
				? off
				: yield* openAiEmbed(embed, config.ai.embed, files.get, run)
	};
	const vapid = config.vapid;
	const facilities: Facilities = {
		storage: { database, files: filesPort },
		logs: { runtime: memoryLog(log), audit },
		transactional: {
			mail: messages.mail,
			sms: messages.sms,
			phone: messages.phone,
			fixed_codes: messages.fixed_codes,
			push: (database) => {
				// a gone subscription is deleted on the database the engine hands over
				const db = {
					write: (statement: Parameters<typeof database.write>[0]) =>
						Effect.tryPromise({
							try: (signal) => database.write(statement, undefined, signal),
							catch: Port.failure('push')
						})
				};
				const ios = apns(db, config.apns);
				const webPush = vapid === null ? undefined : push(db, vapid, config.public_url);
				return {
					send: (_kind, message, signal) =>
						run(
							Schema.decodeUnknownEffect(PushBody)(message).pipe(
								Effect.mapError(Port.failure('push')),
								Effect.flatMap((input) =>
									input.subscription.kind === 'apns'
										? ios.send({ _tag: 'Push', ...input })
										: webPush === undefined
											? Port.unavailable('push', 'This host has no VAPID keys.')
											: webPush.send({ _tag: 'Push', ...input })
								)
							),
							{ signal }
						)
				};
			},
			challenge:
				config.turnstile === null
					? off
					: cloudflare(config.turnstile.site_key, config.turnstile.secret)
		},
		intelligence,
		ports: {
			webhooks: { public_url: config.public_url },
			outbound: { http: http_port, tcp: tcp_port }
		},
		keys: keys_port(config.master_key)
	};
	const converter = config.providers.CONVERT;
	const convert =
		converter === undefined
			? undefined
			: ((): NonNullable<Serving['convert']> => {
					const endpoint = { url: converter.endpoint, key: converter.credential };
					const documents = document_converter(endpoint);
					const { ingest } = document_ingester(endpoint);
					const { transform } = file_transformer(endpoint);
					// Match the agent's 256 MiB limit for a file held in memory.
					const held = async (file: IngestFile, signal: AbortSignal): Promise<IngestFile> => {
						if (file.bytes !== undefined) return file;
						const { key, ...meta } = file;
						return { ...meta, bytes: await filesPort.get(key, 256 * 1024 * 1024, signal) };
					};
					return {
						targets: documents.targets,
						convert: (source, to, o, signal) => run(documents.convert(source, to, o), { signal }),
						preview_pdf: (source, options, signal) =>
							run(documents.previewPdf(source, options), { signal }),
						ingest: async (file, options, signal) =>
							ingest(await held(file, signal), options, signal),
						transform: async (files, how, signal) =>
							transform(await Promise.all(files.map((file) => held(file, signal))), how, signal)
					};
				})();
	const geo =
		config.providers.GEO === undefined
			? undefined
			: yield* nominatim(config.providers.GEO.endpoint);
	const web = config.providers.WEB === undefined ? undefined : publicWeb();
	const search = config.providers.SEARCH;
	const render =
		config.render === null
			? undefined
			: yield* chromium_render(config.public_url, config.render.cdp);
	const serving: Serving = {
		providers: yield* to_drivers(drivers(), run),
		oauth: {
			...(config.google_oauth === null ? {} : { google: config.google_oauth }),
			...(config.github_oauth === undefined ? {} : { github: config.github_oauth })
		},
		...(convert === undefined ? {} : { convert }),
		...(geo === undefined
			? {}
			: {
					geocoder: {
						search: (query, signal) => run(geo.search(query), { signal }),
						reverse: (point, signal) => run(geo.reverse(point), { signal })
					}
				}),
		...(web === undefined
			? {}
			: { web: { read: (url, signal, o) => run(web.read(url, o), { signal }) } }),
		...(render === undefined ? {} : { render }),
		...(search === undefined
			? {}
			: {
					host_tools: [webSearch({ endpoint: search.endpoint, credential: search.credential })]
				}),
		shell: {
			...(config.environment === null ? {} : { environment: config.environment }),
			...(vapid === null ? {} : { push: { public_key: vapid.public_key } })
		}
	};
	return { facilities, serving };
});
