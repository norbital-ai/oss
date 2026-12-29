// `@norbital-ai/host-api`: the contract between a host and a Fuselage release. A host (Colony, fuselage-server, a third
// party's) depends on this package, never on Fuselage's engine; a release's Fuselage depends on it and answers it. It owns
// every type that crosses: the `HostApi` a release answers (`host.ts`), the facilities and ports a host supplies
// (`facilities.ts`, `ai.ts`, `browser.ts`, `guest.ts`, `media.ts`, `integrations.ts`, `db.ts`, `logs.ts`, `audit.ts`),
// the authority a host reads (`authority.ts`), what a host adds to the agent (`tools.ts`), the skills a workspace
// installs (`skills.ts`) and Studio's port (`studio.ts`), with the failures they share (`errors.ts`), the `Port` helpers
// that call them and the SQL wire both database adapters and the engine share (`wire.ts`). It also holds the adapters
// every host binds the same way: System 1 (`system-1.ts`), Norbital Convert (`convert.ts`), the deadline timer
// (`deadline-timer.ts`) and the recovery storage contract's reads of a branch without its release (`storage.ts`).
//
// Versioning: `HOST_API_VERSION` is the current protocol integer, bumped on any wire change either side could misread;
// `SUPPORTED_HOST_API_VERSIONS` (`SupportedHostApiVersion`) lists every major version this package speaks, mapped to
// its contract by `HostApiByVersion` and adapted exhaustively via `HostProtocolAdapter` / `HostProtocolRegistry`.
// The package has its own version, as Fuselage has; a host checks the one a release declares with the
// `supports(version)` type predicate.
//
// Shared Node and Bun 1.5 host ports (including `BunSqlDb`, `PgliteDb`, and the `node:vm` guest runner) and signed
// host operations live in `@norbital-ai/host-api/node`; nothing here requires Node or Bun host APIs.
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
export { client_page, MIME, type ClientPage } from './client.ts';
export type { ArtifactPort, ArtifactStat, Release, Signal } from './ports.ts';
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
export * from './mcp-link.ts';
export * from './facilities.ts';
export * from './tools.ts';
export * from './skills.ts';
export * from './typing.ts';
export * from './diagnostic.ts';
export * from './verify.ts';
export * from './studio.ts';
export * from './test-results.ts';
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
export {
	document_converter,
	document_ingester,
	file_transformer,
	type DocumentConverter
} from './convert.ts';
export { tree_digest, tree_hash } from './digest.ts';
