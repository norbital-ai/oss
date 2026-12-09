// `@norbital-ai/host-api/node`: the Node-only parts of the contract — signed host operations —
// and the one Node implementation of the ports every host (Colony, fuselage-server, fuselage-cli) supplies.
// Nothing here enters the cell bundle.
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
	console_hook,
	digest,
	digest_hook,
	GUEST_CONSOLE,
	GUEST_CRYPTO,
	module_script,
	random_stream,
	type GuestHooks,
	type GuestSaid,
	type ImportDeclaration
} from './node/guest-hooks.ts';
export { bundler } from './node/bundler/index.ts';
export { artifact_port } from './node/artifact.ts';
export { images_port } from './node/images.ts';
export { keys_port } from './node/keys.ts';
export { loopback_mcp_port, mcp_port } from './node/mcp.ts';
export {
	download_media,
	store_media,
	type DownloadOptions,
	type DownloadSink
} from './node/download.ts';
export { tenant_db_port } from './node/db/port.ts';
export { PgliteDb, Pristine, type PgliteClient } from './node/db/pglite.ts';
export { PostgresDb, type PgClient } from './node/db/postgres.ts';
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
	type Address,
	type PageWrite,
	type Resolve
} from './node/net.ts';
export { loopback_tcp_port, tcp_port } from './node/tcp.ts';
export {
	type_service,
	type Held,
	type LangDiagnostic,
	type LangPosition
} from './node/typing/workspace.ts';
export { cell_api, cell_version, esm_api, esm_api_v3, esm_api_v4, vm_cell, type VmCell } from './node/cell.ts';
export { cron_clock } from './node/cron-clock.ts';
export { node_guests, type NodeGuestsOptions } from './node/guests.ts';
export { HOST_FILE, host_file_of, host_module, load_host } from './node/host-file.ts';

export { publicWeb, type PublicPage, type WebReader } from './node/web.ts';
export { extractDocumentText } from './node/documents.ts';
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
