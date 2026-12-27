# Releasing

What this repository publishes, how a release is made, and who takes it.

| Published                                                    | Where                                              | Version                                                               |
| ------------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------------------------- |
| `fuselage`, `fuselage-cli`, `fuselage-server` (the product)  | GitHub Packages, under `@norbital-ai`              | one release version, the root `package.json`'s                        |
| `app-shell`, `host-api`, `providers`, `store`, `ui` (shared) | the same                                           | each its own, raised when its bytes change                            |
| Norbital Convert                                             | `ghcr.io/norbital-ai/convert`, for amd64 and arm64 | `services/convert/package.json`'s, published once by its own workflow |

A published version is immutable: a change of bytes takes a new version. Nothing here moves a consumer. A template pins its
own Fuselage release until its author raises it, and a workspace moves when its owner says so.

## Release the packages

1. Set the versions: `bun run bump <version> [--shared=<package>:<version>,…]`. It writes the product version to the root
   and the three product manifests, the named shared versions, a new patch for every shared package that depends on
   one of them, `packages/fuselage/toolchain.json` and `bun.lock`.
2. Write `changelog/<version>.md`: a `breaking: true|false` header, then what the release changes for a workspace.
   `breaking: true` means a workspace's source must change to take it, and the entry says how.
   A new column of a platform table fills the rows workspaces already hold with a step in `PLATFORM_DATA`
   (`packages/fuselage/src/engine/schema/engine.ts`), never with SQL in the entry for people to paste.
3. Run `bun run check`. Its last step, `publication:check`, packs every public archive from a clean copy of the source, refuses
   a product package off the release version, a stale `bun.lock` or a missing changelog entry, then installs the
   archives together in an empty graph and imports every export.
4. Merge to `main`. When CI passes, the release workflow builds and packs the exact commit CI passed and publishes each
   package whose version the registry does not hold. A version already there with the same bytes is skipped; one with
   different bytes fails the release before anything is published. When the product was published, its changelog entry
   becomes the GitHub Release `v<version>`.
5. Raise each consumer's manifest and lockfile in one commit, once the version is on the registry: a manifest without its
   lockfile fails a frozen install. Templates use `fuselage templates lock`.

The workflow's job summary records the package key, a hash over every archive's name, version and sha512: the audit record
of the bytes it published.

## Changelog

`changelog/` holds one entry per product release (`scripts/lib/changelog.ts` reads it). A host learns of a release when its
operator announces it, with every entry. From then on the host offers the release to its workspaces. One that asked for
automatic updates takes it by itself when no entry between its version and the release is breaking; otherwise the entries go
to the workspace's agent, which makes the change for its people to merge.

## Registry

Archives publish with npm provenance under the `realm-v25` dist-tag. `latest` never moves, so pin exact versions. Consumers set
the `@norbital-ai` scope and a read token in `.npmrc`.

| Setting                                | What it does                                                           |
| -------------------------------------- | ---------------------------------------------------------------------- |
| `NORBITAL_PACKAGE_REGISTRY` (variable) | the registry to publish to; `https://npm.pkg.github.com` when unset    |
| `NPM_REGISTRY_TOKEN` (secret)          | the credential to publish with; the workflow's GitHub token when unset |

`scripts/resolve-published-packages.ts` packs the set (`--source workspace`, what the workflow runs) or downloads and
verifies a published one (`--source registry`), and writes each package's name, version, tarball and sha512 to `--output`.

## Template releases

Templates are released from [their own repositories](https://github.com/norbital-ai/templates). CI runs one `fuselage build` per
template, and `fuselage templates publish` packs its bundle, source and seed, each named by its digest, for a release store. A
host serves that release only once its operator names the bundle digest.
