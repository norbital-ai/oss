# Hosts and facilities

Hosts run bundles and provide facilities (database, files, logs, mail, AI, network, builds and checks, secrets key; interfaces are Promise + AbortSignal).

- **Tethered (default):** Colony supplies every facility; templates write no host code, keys or env vars.
- **Untethered:** `norbital.host.ts` (or `--host=<file>`, never in a release) default-exports `satisfies Facilities` (optional `serving`). Required: `database`, `files`, `mail` (sign-in codes, invitations, and `fuselage.mail` notices to members with Email switched on), logs, `keys`; omit optional members explicitly with `off` (no defaults/env reads inside Fuselage; adapters live in host code).
- **Needs:** recorded from declarations (`sms`/`phone` from phone sign-up — host transactional SMS carries sign-in and invitation codes, and every notice to a member with SMS switched on; `push` delivers `fuselage.push` inbox alerts; `challenge`, `system1`/`system2` from `ai`, `embed` from `ai.embeddings`, `webhooks`/`outbound` from integrations/secrets). Activation refuses unmet needs; `off` optional members fail `Unavailable`.
- **`fuselage dev`:** with host file serves untethered at `127.0.0.1:5180` with hot `.svelte` updates and model rebuilds; without (or `--tethered`) updates `.norbital/` for local Colony.
