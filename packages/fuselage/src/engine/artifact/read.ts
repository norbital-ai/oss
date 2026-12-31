// A host's reading of the artifact, without the build toolchain: `@norbital-ai/fuselage/artifact`. `fuselage build`
// writes what this reads (fuselage-cli's compiler/artifact/index.ts); `artifact.json` and `manifest.json` are decoded here, once.
// Every read goes through Effect's `FileSystem` and `Path`: on a host they are its artifact port, which resolves
// symlinks and refuses a path outside the release, so containment here is a check of the path's shape.
import { sha256_hex } from '@norbital-ai/store';
import { Effect, FileSystem, Path, Predicate, Result, Schema, Stream } from 'effect';
import * as EffectArray from 'effect/Array';
import release from '../../../package.json' with { type: 'json' };
import type { Json } from '../../decl/values.ts';
import type { RowData } from '../contracts.ts';
import { ManifestInvalid } from '../errors.ts';
import { FuselageError } from '../../protocol/errors.ts';
import type { TenantDbShape } from '../db/tenant-db.ts';
import type { Files } from '../ports.ts';
import { decode_manifest, type EngineManifest } from '../manifest.ts';
import { tree_hash, type GuestProgram, type WorkspacePort } from '@norbital-ai/host-api';
import { fingerprint, schema_slice } from '../schema/plan.ts';
import { migration_schema, read_migrations, type MigrationBundle } from '../schema/migrations.ts';
import { current } from '@norbital-ai/store';
import { equal_json } from '@norbital-ai/store/kind';
import { from_store } from '../../protocol/errors.ts';
import { packLoader, type Pack, type PackSource, type SeedAsset } from '../write/pack.ts';
import { boot_triggers } from '../runs/queue.ts';

/** Schema of a release's `artifact.json`: its contract, handle, schema fingerprint, entries and recorded digests. */
export const ArtifactJson = Schema.Struct({
	format: Schema.Literal(1),
	/** The engine contract this artifact was built against; a host refuses one it does not implement. */
	contract: Schema.String,
	/** The `HOST_API_VERSION` this engine speaks, for a host to read before it boots the release. */
	host_api: Schema.Number,
	/** The tenant handle (`norbital.template.json` `key`, else the directory name) and the display name. */
	handle: Schema.String,
	name: Schema.String,
	/** The schema fingerprint `plan`/`apply_migrations` record. */
	schema: Schema.String,
	/** Deterministic digest of declared time triggers and dynamic-zone crons (used by hosts to detect timer-only releases). */
	timers: Schema.String,
	client: Schema.Struct({
		entry: Schema.String,
		css: Schema.Array(Schema.String),
		/** Compiler-fingerprinted files that may retain the same URL across releases. */
		immutable: Schema.Array(Schema.String),
		public_routes: Schema.Array(Schema.String),
		has_embeds: Schema.Boolean
	}),
	/**
	 * Public routes (`app/<app>/<page>`, `kiosk/<kiosk>/<page>`) carry their own browser entry and CSS and a private,
	 * bounded server program under `server/`, outside the statically served `client/`.
	 */
	pages: Schema.Record(
		Schema.String,
		Schema.Struct({
			entry: Schema.String,
			css: Schema.Array(Schema.String),
			server: Schema.Struct({
				file: Schema.String,
				sha256: Schema.String,
				script: Schema.optionalKey(Schema.String),
				script_sha256: Schema.optionalKey(Schema.String)
			})
		})
	),
	/** sha256 of manifest.json, guest.mjs, optional pre-lowered guest.script.js, and every client/server file; `hash` covers all of it. */
	hashes: Schema.Struct({
		manifest: Schema.String,
		guest: Schema.String,
		guest_script: Schema.optionalKey(Schema.String),
		client: Schema.String,
		server: Schema.String
	}),
	hash: Schema.String
});
export type ArtifactJson = typeof ArtifactJson.Type;
/** A release `read_artifact` verified and decoded: its descriptor, manifest, migrations and loaded guest programs. */
export type Artifact = {
	dir: string;
	artifact: ArtifactJson;
	manifest: EngineManifest;
	migrations: MigrationBundle;
	guest: GuestProgram;
	client: string;
	pages: Readonly<
		Record<
			string,
			{ readonly program: GuestProgram; readonly entry: string; readonly css: readonly string[] }
		>
	>;
};

/** The artifact key for a page in an app, including apps with the kiosk shell. */
export const page_route_key = (m: EngineManifest, name: string) =>
	`${m.apps[name.slice(0, name.lastIndexOf('/'))]?.shell === 'kiosk' ? 'kiosk' : 'app'}/${name}`;

/** Portal chrome does not decide SSR. Only apps for audiences other than members have public bundles. */
export function public_page_keys(m: EngineManifest): readonly string[] {
	return Object.entries(m.apps)
		.flatMap(([name, app]) =>
			(app.audience ?? 'members') === 'members'
				? []
				: Object.keys(app.pages).map((page) => page_route_key(m, `${name}/${page}`))
		)
		.sort();
}

// ponytail: the digest is of the package release, not yet of the manifest JSON Schema + guest ABI descriptor;
// switch when those descriptors exist as files.
/**
 * This engine's contract digest, recorded in each `artifact.json` it builds. The engine refuses any other contract.
 */
export const CONTRACT = sha256_hex(`${release.name}@${release.version}`);

/** Sorted `/`-separated relative paths of every file under `dir`; empty when `dir` does not exist. */
export const tree = Effect.fn('fuselage.artifactTree')(function* (dir: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	if (!(yield* fs.exists(dir))) return [];
	const files: string[] = [];
	for (const name of yield* fs.readDirectory(dir, { recursive: true }))
		if ((yield* fs.stat(path.join(dir, name))).type === 'File')
			files.push(name.split(path.sep).join('/'));
	return files.sort();
});
/** An artifact's `hash`: sha256 over its descriptor body and the tree hashes of its assets, skills, workspace source and migrations. */
export const artifact_hash = Effect.fn('fuselage.artifactHash')(function* (
	dir: string,
	body: Omit<ArtifactJson, 'hash'>
) {
	const path = yield* Path.Path;
	return sha256_hex(
		JSON.stringify([
			body,
			yield* tree_hash(path.join(dir, 'assets')),
			yield* tree_hash(path.join(dir, 'skills')),
			yield* tree_hash(path.join(dir, 'workspace', 'src')),
			yield* tree_hash(path.join(dir, 'migrations'))
		])
	);
});

// `hash` covers the body as written: a decoded struct takes its schema's key order, the order `fuselage build` writes
const decodeArtifactJson = Schema.decodeUnknownResult(Schema.fromJsonString(ArtifactJson));
const decodeJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown));
/** A file of the artifact, whole; one that cannot be read refuses activation. */
const file = (path: string) =>
	Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFile(path)).pipe(
		Effect.mapError((cause) =>
			FuselageError.make(
				'not_found',
				'admission',
				`${path} cannot be read; run fuselage build`,
				cause
			)
		)
	);
const text = (path: string) => Effect.map(file(path), (b) => new TextDecoder().decode(b));

/**
 * Activation's reading of an artifact: refuses a contract this engine does not implement, an `artifact.json` or
 * `manifest.json` that does not decode (`ManifestInvalid`), a trigger that cannot run, a manifest whose schema is not the
 * one recorded, and any file whose digest is not the recorded one — the manifest, the guest, the client tree, and through
 * `hash` the assets, skills, workspace source and migrations. `physical.json` is held to the migrations' own lock.
 */
export const read_artifact = Effect.fn('fuselage.readArtifact')(function* (
	dir: string,
	/** `executed`: a host that admitted the release already checked its trees; only what runs here is checked again. */
	digests: 'all' | 'executed' = 'all'
) {
	const fs = yield* FileSystem.FileSystem;
	const { join } = yield* Path.Path;
	const at = join(dir, 'artifact.json');
	if (!(yield* fs.exists(at)))
		return yield* FuselageError.make(
			'not_found',
			'admission',
			`${dir} holds no artifact.json; run fuselage build`
		);
	const artifact = yield* Effect.fromResult(
		decodeArtifactJson(yield* text(at), { onExcessProperty: 'error' }).pipe(
			Result.mapError((e) => new ManifestInvalid({ issues: e.message.split('\n') }))
		)
	);
	if (artifact.contract !== CONTRACT)
		return yield* FuselageError.make(
			'contract',
			'admission',
			`the artifact was built for engine contract ${artifact.contract.slice(0, 12)}…, which this host does not implement; rebuild it`
		);
	const manifestText = yield* text(join(dir, 'manifest.json'));
	const manifest = yield* Effect.fromResult(
		Result.flatMap(
			decodeJsonUnknown(manifestText).pipe(
				Result.mapError((e) => new ManifestInvalid({ issues: [`manifest.json: ${e.message}`] }))
			),
			decode_manifest
		)
	);
	yield* boot_triggers(manifest);
	const migrations = yield* read_migrations(join(dir, 'migrations'), join(dir, 'physical.json'));
	yield* current(migrations.snapshot, migration_schema(manifest)).pipe(Effect.mapError(from_store));
	if (fingerprint(schema_slice(manifest)) !== artifact.schema)
		return yield* FuselageError.make(
			'schema_mismatch',
			'admission',
			'manifest.json does not match the artifact schema hash'
		);
	const map = join(dir, 'guest.mjs.map');
	const guestScriptPath = join(dir, 'guest.script.js');
	const guestScript =
		artifact.hashes.guest_script !== undefined ? yield* text(guestScriptPath) : undefined;
	const guest: GuestProgram = {
		source: yield* text(join(dir, 'guest.mjs')),
		...(guestScript === undefined ? {} : { script: guestScript }),
		...(digests !== 'executed' && (yield* fs.exists(map)) ? { source_map: yield* text(map) } : {})
	};
	const assets = join(dir, 'guest-assets');
	if (yield* fs.exists(assets)) {
		const held: { [hash: string]: Uint8Array } = {};
		for (const hash of yield* fs.readDirectory(assets)) {
			const bytes = new Uint8Array(yield* file(join(assets, hash)));
			if (sha256_hex(bytes) !== hash)
				return yield* FuselageError.make(
					'corrupt',
					'admission',
					`the artifact's server asset ${hash.slice(0, 12)}… does not match its sha256; rebuild it`
				);
			held[hash] = bytes;
		}
		guest.assets = held;
	}
	const { format, contract, host_api, handle, name, schema, timers, client, pages, hashes } =
		artifact;
	const actual = {
		manifest: sha256_hex(manifestText),
		guest: sha256_hex(guest.source),
		...(guestScript === undefined ? {} : { guest_script: sha256_hex(guestScript) }),
		...(digests === 'executed'
			? {}
			: {
					client: yield* tree_hash(join(dir, 'client')),
					server: yield* tree_hash(join(dir, 'server'))
				})
	};
	const bad =
		Object.entries(actual).find(([k, v]) => new Map(Object.entries(hashes)).get(k) !== v)?.[0] ??
		(digests === 'executed' ||
		(yield* artifact_hash(dir, {
			format,
			contract,
			host_api,
			handle,
			name,
			schema,
			timers,
			client,
			pages,
			hashes
		})) === artifact.hash
			? undefined
			: 'hash');
	if (bad !== undefined)
		return yield* FuselageError.make(
			'artifact_digest',
			'admission',
			`the artifact's ${bad} does not match its recorded digest; rebuild it`
		);
	const expectedPages = public_page_keys(manifest);
	if (!equal_json(Object.keys(pages).sort(), expectedPages))
		return yield* FuselageError.make(
			'artifact_digest',
			'admission',
			'the artifact must contain exactly the public page programs declared by its manifest; rebuild it'
		);
	const pagePrograms: Record<
		string,
		{ program: GuestProgram; entry: string; css: readonly string[] }
	> = {};
	const canonicalFile = (name: string) =>
		name.length > 0 &&
		!name.includes('\\') &&
		!name.includes('\0') &&
		name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
	for (const route of expectedPages) {
		const page = pages[route];
		if (
			page === undefined ||
			!/^(?:app|kiosk)\/(?:[a-z][a-z0-9_]*\/)+[a-z][a-z0-9_]*$/.test(route) ||
			page.server.file !== `server/${route}.mjs` ||
			![page.entry, ...page.css].every(canonicalFile)
		)
			return yield* FuselageError.make(
				'artifact_digest',
				'admission',
				`the public page ${route} has an invalid artifact path; rebuild it`
			);
		for (const name of [page.entry, ...page.css, `public/${route}/index.html`])
			if ((yield* fs.stat(join(dir, 'client', name))).type !== 'File')
				return yield* FuselageError.make(
					'artifact_digest',
					'admission',
					`the public page ${route} names a browser file outside its client tree`
				);
		const absolute = join(dir, page.server.file);
		const source = yield* text(absolute);
		if (sha256_hex(source) !== page.server.sha256)
			return yield* FuselageError.make(
				'artifact_digest',
				'admission',
				`the public page ${route} does not match its server program digest; rebuild it`
			);
		const map = `${absolute}.map`;
		const program: GuestProgram = { source };
		if (page.server.script !== undefined || page.server.script_sha256 !== undefined) {
			if (
				page.server.script !== `server/${route}.script.js` ||
				page.server.script_sha256 === undefined
			)
				return yield* FuselageError.make(
					'artifact_digest',
					'admission',
					`the public page ${route} has an invalid pre-lowered server script path; rebuild it`
				);
			const lowered = yield* text(join(dir, page.server.script));
			if (sha256_hex(lowered) !== page.server.script_sha256)
				return yield* FuselageError.make(
					'artifact_digest',
					'admission',
					`the public page ${route} does not match its pre-lowered script digest; rebuild it`
				);
			program.script = lowered;
		}
		if (digests !== 'executed' && (yield* fs.exists(map))) program.source_map = yield* text(map);
		const assets = join(dir, `server/${route}.assets`);
		if (yield* fs.exists(assets)) {
			const held: Record<string, Uint8Array> = {};
			for (const hash of yield* fs.readDirectory(assets)) {
				const bytes = new Uint8Array(yield* file(join(assets, hash)));
				if (sha256_hex(bytes) !== hash)
					return yield* FuselageError.make(
						'artifact_digest',
						'admission',
						`the public page ${route} has a corrupt server asset; rebuild it`
					);
				held[hash] = bytes;
			}
			program.assets = held;
		}
		pagePrograms[route] = { program, entry: page.entry, css: page.css };
	}
	return {
		dir,
		artifact,
		manifest,
		migrations,
		guest,
		client: join(dir, 'client'),
		pages: pagePrograms
	} satisfies Artifact;
});

/**
 * The artifact's `workspace/` (the source `fuselage build` copied) as the agent's workspace port; `undefined` for an
 * artifact built without one. A path never leaves the directory.
 */
export const workspace_files = Effect.fn('fuselage.workspaceFiles')(function* (
	artifactDir: string
) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	const dir = path.join(artifactDir, 'workspace');
	if (!(yield* fs.exists(dir))) return undefined;
	// the type setup beside the source is the language tool's, not the agent's to search
	const list = (yield* tree(dir)).filter((file) => !file.startsWith('.norbital/'));
	return {
		// repository-health:allow EFF3 -- WorkspacePort is the host's Promise ABI.
		files: async () => list,
		// repository-health:allow EFF3 -- WorkspacePort is the host's Promise ABI.
		read: (name) =>
			list.includes(name)
				? Effect.runPromise(fs.readFileString(path.join(dir, name)))
				: Promise.resolve(null)
	} satisfies WorkspacePort;
});

/** The artifact's skill folders (`skills/<name>/`): one file's bytes, by the skill and its path in the folder. */
export const skill_files = Effect.fn('fuselage.skillFiles')(function* (artifactDir: string) {
	const fs = yield* FileSystem.FileSystem;
	const path = yield* Path.Path;
	// repository-health:allow EFF3 -- the agent's skill files are the host's Promise ABI.
	return (skill: string, file: string): Promise<Uint8Array> =>
		file.split('/').some((part) => part === '' || part === '.' || part === '..')
			? Promise.reject(new Error(`'${file}' is not a path in a skill`))
			: Effect.runPromise(fs.readFile(path.join(artifactDir, 'skills', skill, file)));
});

/** A seed row's `file` value names a pack asset as `{ asset: '<path under assets/>' }` (or an array of them). */
export const asset_path = (v: unknown): string | undefined =>
	Predicate.isObject(v) && 'asset' in v && typeof v.asset === 'string' ? v.asset : undefined;
const uuidOf = (s: string) => {
	const h = sha256_hex(s);
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

type SeedFile = { field: string; path: string; asset: SeedAsset };
/**
 * The pack's rows with each `{ asset }` value of a `file` field as the `FileRef` of a `sys_file` row (one per model,
 * field and asset; ids derived, so a reload is the same), and those files by id. An asset the pack lacks refuses the pack.
 */
const seedFiles = (m: EngineManifest, meta: Pack['meta']) => {
	const assets = new Map(meta.assets.map((a) => [a.path, a]));
	const files = new Map<string, SeedFile>();
	const ref = (c: string, f: string, v: Json): Result.Result<Json, FuselageError> => {
		const path = asset_path(v);
		if (path === undefined) return Result.succeed(v);
		const asset = assets.get(path);
		if (asset === undefined)
			return Result.fail(
				FuselageError.make(
					'seed_decode',
					'decode',
					`seed ${c}.${f}: the pack has no asset '${path}'`
				)
			);
		const id = uuidOf(`${c}.${f}\0${path}`);
		files.set(id, { field: `${c}.${f}`, path, asset });
		return Result.succeed({
			id,
			name: path.slice(path.lastIndexOf('/') + 1),
			mime: asset.content_type,
			bytes: asset.bytes,
			sha256: asset.sha256
		}); // a seeded FileRef carries its size
	};
	/** One row of `c` as it is restored; `files` fills as the rows go by. */
	const rowOf = (c: string, r: RowData) =>
		Result.gen(function* () {
			const row: { [f: string]: Json } = { ...r };
			for (const [f, k] of Object.entries(m.models[c]?.fields ?? {})) {
				const v = row[f];
				if (k.kind === 'file' && v !== undefined)
					row[f] = EffectArray.isArray<typeof v>(v)
						? yield* Result.all(v.map((x) => ref(c, f, x)))
						: yield* ref(c, f, v);
			}
			return row;
		});
	return { files, rowOf };
};

/**
 * `packLoader` with the pack's assets: each `{ asset }` value of a `file` field becomes the `FileRef` of a
 * `sys_file` row, and each asset's bytes are put in the files store once, in bounded batches after the rows; a last step
 * records the `sys_file` rows. Nothing is stored when the database already had rows.
 */
export const pack_asset_loader = Effect.fn('fuselage.packAssetLoader')(function* (
	db: TenantDbShape,
	m: EngineManifest,
	pack: PackSource,
	files: Files['Service'],
	now: string
) {
	const pathService = yield* Path.Path;
	const seeded = seedFiles(m, pack.meta);
	const rows = yield* packLoader(
		db,
		m,
		{
			...pack,
			rows: (c, from) =>
				pack.rows(c, from).pipe(Stream.mapEffect((row) => Effect.fromResult(seeded.rowOf(c, row))))
		},
		now
	);
	type AssetLoaderPhase =
		| { readonly _tag: 'Rows' }
		| { readonly _tag: 'Assets'; readonly pending: SeedFile[]; readonly keys: Map<string, string> }
		| { readonly _tag: 'Done'; readonly outcome: 'loaded' | 'hadRows' };
	let phase: AssetLoaderPhase = { _tag: 'Rows' };
	const store = (path: string, asset: SeedAsset) =>
		Effect.gen(function* () {
			const bytes = yield* pack.asset(path);
			return (yield* files
				.put(bytes, { name: pathService.basename(path), mime: asset.content_type })
				.pipe(
					Effect.timeoutOrElse({
						duration: '60 seconds',
						orElse: () =>
							Effect.fail(
								FuselageError.make(
									'timeout',
									'facility',
									`storing the seed asset ${path} took longer than 60 s`
								)
							)
					})
				)).key;
		});
	const record = (keys: ReadonlyMap<string, string>) =>
		db.write({
			text: `INSERT INTO sys_file (id, name, mime, size, key, sha256, field, created_at)
		SELECT x.id, x.name, x.mime, x.size, x.key, x.sha256, x.field, $2::timestamptz
		FROM jsonb_to_recordset($1::jsonb) AS x(id text, name text, mime text, size int, key text, sha256 text, field text) ON CONFLICT (id) DO NOTHING`,
			params: [
				JSON.stringify(
					[...seeded.files].map(([id, { field, path, asset }]) => ({
						id,
						name: pathService.basename(path),
						mime: asset.content_type,
						size: asset.bytes,
						key: keys.get(path),
						sha256: asset.sha256,
						field
					}))
				),
				now
			]
		});
	const step = Effect.gen(function* () {
		if (phase._tag === 'Done') return phase.outcome;
		if (phase._tag === 'Rows') {
			const loaded = yield* rows.step;
			if (loaded === 'more') return loaded;
			if (loaded === 'hadRows' || seeded.files.size === 0) {
				phase = { _tag: 'Done', outcome: loaded };
				return loaded;
			}
			phase = {
				_tag: 'Assets',
				pending: [...new Map([...seeded.files.values()].map((f) => [f.path, f])).values()],
				keys: new Map()
			};
			return 'more' as const;
		}
		const { pending, keys } = phase;
		// Bound both requests and retained media in one host entry; a larger single asset still runs alone.
		const batch: SeedFile[] = [];
		let bytes = 0;
		while (batch.length < 4) {
			const next = pending[pending.length - 1 - batch.length];
			if (next === undefined || (batch.length > 0 && bytes + next.asset.bytes > 8 * 1024 * 1024))
				break;
			batch.push(next);
			bytes += next.asset.bytes;
		}
		if (batch.length > 0) {
			yield* Effect.forEach(
				batch,
				(next) =>
					store(next.path, next.asset).pipe(
						Effect.tap((key) => Effect.sync(() => keys.set(next.path, key)))
					),
				{ concurrency: 4, discard: true }
			);
			pending.length -= batch.length;
			return 'more' as const;
		}
		yield* record(keys);
		phase = { _tag: 'Done', outcome: 'loaded' };
		return 'loaded' as const;
	});
	return { step };
});
/** Facilities and declaration refusals a host checks before activating the verified artifact. */
export function activation_requirements(m: EngineManifest): {
	files: true;
	mail: true;
	secrets: boolean;
	issues: readonly string[];
} {
	const secrets = m.workspace.secrets ?? {};
	const oauth = Object.entries(m.integrations).flatMap(([name, d]) =>
		d.oauth === undefined ? [] : [[name, d.oauth] as const]
	);
	const issues: string[] = [];
	for (const [name, o] of oauth)
		for (const variable of [o.client, o.secret])
			if (!Object.hasOwn(secrets, variable))
				issues.push(
					`integration '${name}' signs in with secret '${variable}', which src/+secrets.ts does not declare`
				);
	return {
		files: true,
		mail: true,
		secrets: oauth.length > 0 || Object.keys(secrets).length > 0,
		issues
	};
}
