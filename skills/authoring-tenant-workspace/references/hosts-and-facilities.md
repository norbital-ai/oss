# Hosts and facilities

A host runs the built workspace and provides its facilities: database, files, logs, mail, AI, network, builds and a key for secrets.

- On Colony every facility is there. A workspace writes no host code, keys or environment variables.
- Elsewhere a `norbital.host.ts`, or `--host=<file>`, default-exports the `Facilities`. `database`, `files`, `mail`, logs and `keys` are required. Every other facility is given or set to `off`. It never enters a release.
- Needs follow from what source declares: phone sign-up needs text messages, `ai.embeddings` needs embeddings, integrations need webhooks and outbound requests. A release whose needs are unmet does not activate. A facility set to `off` fails `Unavailable`.
