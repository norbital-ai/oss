# Template repository metadata

One directory per template at repo root:

- `norbital.template.json`: `schema_version: 1`, `key` (`norbital-*` DNS handle), `name`, `description`, `industry`, `tags`, each with an optional `_zh` twin, optional `capabilities` (the framework features it shows), `visibility` (`public` | `unlisted`), generated `counts` (updated by `fuselage build`; omit in new templates; no `seed` block). Directory slug (kebab-case) and `key` (`norbital-*`) may differ — both must be unique across template repos.
- `README.md` (and `README.zh.md` translated whole once English stabilizes): intro, operating model, `docs/` links.
- `docs/screenshots/application.webp` (1920×1080): template card, README lead, `og:image` and picker thumbnail (separate from app `banner` assets).
