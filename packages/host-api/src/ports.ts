// What a host hands over for a release: its id and its files.
/** The abort signal every call takes. */
export type Signal = { readonly signal: AbortSignal };
/** A release path's kind and byte size. */
export type ArtifactStat = { readonly kind: 'file' | 'directory'; readonly size: number };
/**
 * The release's files, read-only. Paths are posix and relative to the release directory (`artifact.json`,
 * `client/index.html`), with no `.`, empty, `\` or NUL segment; `..` only as `../seed/<pack>/…`, the build's seed packs
 * beside the release (`.norbital/bundle` + `.norbital/seed/<pack>`), or `../docs/<file>`, the API reference of the Fuselage
 * release it pins (`build/docs/<file>`, for the agent's `docs` tool). The host refuses any other path and resolves
 * symlinks itself, so a path never leaves those roots. `stat` answers `null` for nothing there; `list` answers every
 * file (never a directory) under `dir`, recursively, relative to `dir`, sorted.
 */
export interface ArtifactPort {
	read(path: string, signal: AbortSignal): Promise<Uint8Array>;
	list(dir: string, signal: AbortSignal): Promise<readonly string[]>;
	stat(path: string, signal: AbortSignal): Promise<ArtifactStat | null>;
}
/** A built workspace: `fuselage build`'s release, with source, format and digests verified by this release. */
export type Release = {
	/** The host's release id (the artifact digest it records): authorities are compiled per release. */
	readonly id: string;
	/** The release's files (`artifact.json`, `client/…`) and its seed packs (`../seed/<pack>/…`), read-only. */
	readonly artifact: ArtifactPort;
};
