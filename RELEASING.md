# Releasing

The product packages (`PRODUCT_PACKAGES` in `@norbital-ai/host-api`'s `first-party.ts`: the SDK, the
CLI and the standalone server) carry the workspace manifest's release version and move together. Each
shared package (`app-shell`, `host-api`, `providers`, `store`, `ui`) keeps its own immutable version
line; a product package pins the exact shared versions it was tested with. A change on `main`
publishes every package whose version is not on GitHub Packages yet.

## Contributor flow

1. Make and verify the package change with `bun run check`.
2. Keep every product manifest at the workspace version in the root `package.json`. Give a shared
   package whose bytes changed a new version first, and pin it exactly where a product depends on it.
3. Write `changelog/<version>.md` for the release version: a `breaking: true|false` header, then what the
   release changes for a workspace. `breaking: true` means a workspace's source must change to take it, and
   the entry says how: a host hands those words to the workspace's agent. `publication:check` fails without
   the entry.
4. Merge to `main`. CI runs the unit suite and the package gates; the release workflow starts only
   once CI has passed, on the exact commit CI passed, and builds, packs, and publishes each package
   whose version is not already on the registry, using the attested archives prepared by
   `resolve-published-packages.ts`. It does not re-run CI's unit, lint and type suite; it does run
   `publication:check` again on the packed archives.
5. After the release publishes, re-resolve and commit every consumer lockfile. A consumer manifest
   bumped to the new version while its lockfile still pins the old one fails its frozen install, so the manifest bump and the lockfile
   must land in the same commit — and neither can land before the version exists on the registry.

`readPublicPackageEntries` rejects a product package whose version differs from the workspace
version and a first-party dependency that is neither a workspace link nor the exact version its
package declares. The publish step skips a version already on the registry only when its published
integrity equals the packed archive's; different bytes at an occupied version fail the release.

## Changelog

`changelog/` holds one entry per product release (`scripts/lib/changelog.ts` reads it). The release workflow
publishes the entry as the GitHub Release `v<version>` on the commit it published. A host learns of a release
when its operator announces it (`env deploy announce` in the realm sends every entry): from then on the host
offers the release to its workspaces, takes it for those that asked for automatic updates when no entry
between their version and it is breaking, and otherwise hands the entries to the workspace's agent.

## Package registry

The workflow defaults the repository variable
`NORBITAL_PACKAGE_REGISTRY` to GitHub Packages (`https://npm.pkg.github.com`). Publication uses
`npm publish --provenance` on the pre-packed archives under `dist/package-archives/`; the resolved
package key is recorded in the job summary as the audit record of exactly which bytes were
published. Set
`NPM_REGISTRY_TOKEN` when publication needs a separate credential (the workflow falls back to the
GitHub token). An already-published version with identical bytes is skipped, not failed — the set converges
rather than turning an ordinary source-only push into a red release. Published archives carry the `realm-v25`
dist-tag; `latest` is not moved, so consumers should pin exact versions. A deployed pin keeps meaning
the bytes it was tested with. Consumers configure the `@norbital-ai`
scope and a read token through `.npmrc`.

## Template releases

Templates are released from their own repositories, whose CI builds each template once and uploads its
release (bundle, source and seed, each named by its digest) to the release store, and which own their
dependency locking. This repository publishes packages
and, separately, the Convert service image.

There is no platform release, no builder image, and no tenant-runtime image. See
[`release/README.md`](./release/README.md) for the complete distribution contract.
