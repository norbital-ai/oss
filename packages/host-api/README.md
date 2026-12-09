# `@norbital-ai/host-api`

The versioned contract between a host and a Fuselage release. A host (Colony, `fuselage-server`, or a third-party host) depends on this package rather than Fuselage's engine; a release's Fuselage depends on it and answers it. Hosts check the version a release declares with the `supports(version)` type predicate against `SUPPORTED_HOST_API_VERSIONS` (`SupportedHostApiVersion`), and drive every one as a `HostApi` (the current contract) through an exhaustive `HostProtocolRegistry` of `HostProtocolAdapter`s.

Entries:

- `@norbital-ai/host-api` — `HOST_API_VERSION`, `SUPPORTED_HOST_API_VERSIONS`, `SupportedHostApiVersion`, `HostApiByVersion`, `HostProtocolAdapter`, `HostProtocolRegistry`, `supports`, `HostApi`, facility/port types, boundary Schemas, Foundry port, errors, SQL wire helpers and the conformance kit
- `@norbital-ai/host-api/node` — shared Node port implementations (including the `node:vm` guest runner) and signed host operations
- `@norbital-ai/host-api/node/guest-hooks` — Node module-loader hooks for confined guest execution
