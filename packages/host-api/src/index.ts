// `@norbital-ai/host-api`: the contract between a host and a Fuselage release. A host (Colony, fuselage-server, a third
// party's) depends on this package, never on Fuselage's engine; a release's Fuselage depends on it and answers it. It owns
// every type that crosses: the `HostApi` a release answers (`host.ts`), the facilities and ports a host supplies
// (`facilities.ts`, `ai.ts`, `browser.ts`, `guest.ts`, `media.ts`, `integrations.ts`, `db.ts`, `logs.ts`, `audit.ts`),
// the authority a host reads (`authority.ts`), what a host adds to the agent (`tools.ts`) and Studio's port
// (`studio.ts`), with the failures they share (`errors.ts`), the `Port` helpers that call them and the SQL wire both
// database adapters and the engine share (`wire.ts`). It also holds the adapters every host binds the same way: System 1
// (`system-1.ts`), Norbital Convert (`convert.ts`), the deadline timer (`deadline-timer.ts`) and the recovery storage
// contract's reads of a branch without its release (`storage.ts`).
//
// Versioning: `HOST_API_VERSION` is the current protocol integer, bumped on any wire change either side could misread;
// `SUPPORTED_HOST_API_VERSIONS` (`SupportedHostApiVersion`) lists every major version this package speaks, mapped to
// its contract by `HostApiByVersion` and adapted exhaustively via `HostProtocolAdapter` / `HostProtocolRegistry`.
// The package version follows the oss release line for publication; a host checks `HostApiCore.version` with the
// `supports(version)` type predicate. Fuselage package versions are independent.
//
// Node-only parts (signed host operations and the Node port implementations) are
// `@norbital-ai/host-api/node`; everything here also runs inside a cell.
export {
	HOST_API_VERSION,
	SUPPORTED_HOST_API_VERSIONS,
	supports,
	type HostApiByVersion,
	type HostProtocolAdapter,
	type HostProtocolRegistry,
	type SupportedHostApiVersion
} from './version.ts';
export { FIRST_PARTY_BUNFIG, FIRST_PARTY_PACKAGES } from './first-party.ts';
export { HostApiFailure, HostDefect, HostFailure } from './failure.ts';
export { ArtifactHeader, FounderAnswer, MintedSession, ReleaseFacts } from './answers.ts';
export {
	MigrationImpact,
	MigrationStepImpact,
	impact_lines,
	impact_text,
	step_name
} from './migration-impact.ts';
export { code_mail } from './code-mail.ts';
export { is_off, off, type Off } from './off.ts';
export { uuidv7, uuidv7_within } from './uuid.ts';
export { Answer, CELL_ABI_VERSION, membrane, Message, type Membrane } from './membrane.ts';
export type { CellEnd, Kernel } from './cell.ts';
export { client_page, MIME, type ClientPage } from './client.ts';
export type { ArtifactPort, ArtifactStat, HostApiCore, Release, Signal } from './ports.ts';
export { conformance, type Check } from './conformance.ts';
export * from './errors.ts';
export { Port, provide_http, type HttpOptions, type Run } from './port.ts';
export * from './db.ts';
export { copiedBatch, copiedSql, db_error, param, parse, storedInstant } from './wire.ts';
export * from './logs.ts';
export * from './audit.ts';
export * from './authority.ts';
export * from './ai.ts';
export * from './browser.ts';
export * from './guest.ts';
export * from './media.ts';
export * from './integrations.ts';
export * from './facilities.ts';
export * from './tools.ts';
export * from './diagnostic.ts';
export * from './studio.ts';
export * from './host.ts';
export * from './storage.ts';
export {
	DeadlineTimer,
	scope_deadlines,
	type DeadlineCompletion,
	type DeadlineEntry
} from './deadline-timer.ts';
export { model_schema } from './json-schema.ts';
export * from './system-1.ts';
export { document_converter, document_ingester, type DocumentConverter } from './convert.ts';
export { tree_digest, tree_hash } from './digest.ts';
