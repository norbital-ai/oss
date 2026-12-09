// The protocol's version. HOST_API is one integer: it is bumped on any change a host or a release on the other side
// could misread, and on nothing else, so equal numbers interoperate whatever Fuselage release answers.
import type { HostApiV1, HostApiV2, HostApiV3, HostApiV4 } from './host.ts';

/** Every HOST_API major version this host contract package speaks; adding a new version requires every host registry to handle it. */
export const SUPPORTED_HOST_API_VERSIONS = [1, 2, 3, 4] as const;
/** Union of every supported HOST_API major version number. */
export type SupportedHostApiVersion = (typeof SUPPORTED_HOST_API_VERSIONS)[number];

/** The current HOST_API this package describes. */
export const HOST_API_VERSION = 4 as const;

/** Typed map from HOST_API major version to its frozen wire contract. */
export type HostApiByVersion = {
	readonly 1: HostApiV1;
	readonly 2: HostApiV2;
	readonly 3: HostApiV3;
	readonly 4: HostApiV4;
};

/** Declarative protocol adapter for one HOST_API major version. */
export type HostProtocolAdapter<V extends SupportedHostApiVersion, Client> = {
	readonly version: V;
	readonly decode: (raw: unknown) => HostApiByVersion[V];
	readonly adapt: (api: HostApiByVersion[V]) => Client;
};

/** Exhaustive compile-time-checked host protocol registry across all supported HOST_API major versions. */
export type HostProtocolRegistry<Client> = {
	readonly [V in SupportedHostApiVersion]: HostProtocolAdapter<V, Client>;
};

/** Narrowing check: hosts and releases interoperate on any version in `SUPPORTED_HOST_API_VERSIONS`. */
export const supports = (version: number): version is SupportedHostApiVersion =>
	SUPPORTED_HOST_API_VERSIONS.some((v) => v === version);
