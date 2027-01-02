# Template repository

One directory for each template at the root of the repository:

- `norbital.template.json`: `schema_version`, `key` (`norbital-*`, a DNS name), `name`, `description`, `industry`, `tags`, each with an optional `_zh` twin, optional `capabilities`, `visibility` (`public` or `unlisted`), and `counts`, which the build writes. The directory and the key may differ; both are unique across repositories.
- `README.md`: introduction, operating model, links into `docs/`. Translate it whole into `README.zh.md` once the English is settled.
- `docs/screenshots/application.webp`, 1920×1080: the template's card. It is not an app's `banner`.
