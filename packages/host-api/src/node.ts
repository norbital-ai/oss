// `@norbital-ai/host-api/node`: the server-side parts of the contract — signed host operations —
// and the shared implementation of the ports every host (Colony, fuselage-server, fuselage-cli) supplies.
export {
	OP_HEADERS,
	OP_WINDOW_MS,
	OpRefused,
	sign_op,
	verify_op,
	type NonceStore,
	type OpKey
} from './op.ts';
export {
	asset_hook,
	compile_guest_script,
	compile_lowered_script,
	compile_module_script,
	compile_prelude_script,
	console_hook,
	create_guest_realm,
	digest,
	digest_hook,
	GUEST_CONSOLE,
	GUEST_CRYPTO,
	is_guest_timeout,
	lower_guest_module,
	module_script,
	normalize_guest_stack,
	normalize_guest_taken,
	random_stream,
	safe_host_call,
	type GuestBootstrap,
	type GuestHooks,
	type GuestPrelude,
	type GuestRealm,
	type GuestSaid,
	type ImportDeclaration
} from './node/guest-hooks.ts';
export { local_bundler, machine_bundler } from './node/bundler/index.ts';
export { artifact_port } from './node/artifact.ts';
export { images_port, make_images_port } from './node/images.ts';
export { WorkerCpu } from './node/worker.ts';
export { keys_port } from './node/keys.ts';
export {
	download_media,
	store_media,
	type DownloadOptions,
	type DownloadSink
} from './node/download.ts';
export { tenant_db_port } from './node/db/port.ts';
export {
	BunSqlDb,
	bunDbError,
	bunParams,
	normalizeBunRows,
	type BunSqlDbOptions,
	type BunSqlExecutor,
	type BunSqlQueryHandle,
	type BunSqlReserved,
	type BunSqlUnsafe
} from './node/db/bun-sql.ts';
export { PgliteDb, Pristine, type PgliteClient } from './node/db/pglite.ts';
export { module_hash } from './node/module-hash.ts';
export {
	connect_public,
	http_port,
	loopback_http_port,
	pinned_lookup,
	public_addresses,
	public_destination,
	public_fetch,
	refuse_platform_addresses,
	read_public_page,
	WEB_PAGE_BYTE_LIMIT,
	type Address,
	type PageWrite,
	type Resolve
} from './node/net.ts';
export { loopback_tcp_port, public_or_loopback_tcp_port, tcp_port } from './node/tcp.ts';
export { TypingError, typingFailed } from './node/typing/process.ts';
export type { PackageSet } from './node/typing/packages.ts';
export { typesClient, type Source, type Types } from './node/typing/client.ts';
export {
	builtIn,
	builtNames,
	changedFiles,
	folderScripts,
	folderSources,
	installation,
	installed,
	workspaceFiles
} from './node/typing/folder.ts';
export { typing_port } from './node/typing/port.ts';
export { diagnosticText, lang_tool } from './node/typing/lang-tool.ts';
export { typeErrors, type Base, type ScriptWorkspace } from './node/typing/questions.ts';
export { host_api_v7, host_api_version } from './node/host-api.ts';
export { cron_clock } from './node/cron-clock.ts';
export { node_guests, type NodeGuestsOptions } from './node/guests.ts';
export { wasm_guests, type WasmGuestsOptions } from './wasm-guests.ts';
export { HOST_FILE, host_file_of, host_module, load_host } from './node/host-file.ts';

export {
	multipart_complete_xml,
	parse_upload_id,
	rfc3986,
	sign_s3_v4,
	type S3Credentials,
	type S3SignInput,
	type S3SignedRequest
} from './node/s3.ts';
export {
	DEEPSEEK_SEARCH_URL,
	SEARCH_EXCERPT_CHARS,
	SEARCH_QUERY_CHARS,
	SearchFailure,
	SearchInput,
	SearchOutput,
	SearchResultItem,
	deepseek_search,
	format_search_query,
	web_search_tool,
	type DeepSeekSearchOptions,
	type DeepSeekSearchRetry,
	type WebSearchToolOptions
} from './node/search.ts';
