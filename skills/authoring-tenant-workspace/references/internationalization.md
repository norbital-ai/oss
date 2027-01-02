# Internationalization

## The workspace's own texts

- English (`'en'`) is the basis, in `src/i18n/+messages.ts`. Each other entry of `languages` needs `src/i18n/+<lang>.messages.ts` with the same keys and the same `{placeholders}`, none empty. A language the platform does not ship (it ships English and Chinese) must cover the framework's keys too. `messages(entries, { partial: true })` lets a locale fall back to the base for what it leaves out.
- With more than one language every text a person reads is a message key:
  - declared titles, sections and descriptions of apps, groups, pages, models, search indexes, automations, integrations and connections, and the labels of secrets and custom fields, without placeholders. A policy's and a custom field's `description` stay plain.
  - `ctx.notify` texts, as a key or `msg('<key>', values)`. Each recipient reads them in their own language.
  - page text, through `ctx.t('<key>', values)`: markup, attributes, toasts and every label given to a control.
- Write no `label` or `help` inline on a field: its words are catalogue keys. Reuse the platform's keys, such as `common.save`.
- The check refuses an undeclared key (`check/messages-undeclared-key`) and plain English that reaches a person (`check/untranslated-text`). Mark a deliberate exception with `<!-- fuselage-check:allow untranslated-text -->`.
- A person reads the language they chose, else their browser's, else the workspace's `locale`. A notice sent outside the app uses the choice, else the `locale`.

## Keys

- `app.<app>.title`, `.description`, `.tab_<page>`, and `app.<group>.title`
- `models.<model>.label`, `.singular`, `.description`, `.fields.<field>`, `.fields.<field>.<value>`, `.help.<field>`, `.syncs.<sync>.label`, `.indexes.<index>.description`. English humanizes names, so write only what differs.
- `automations.<name>.description`, `.input.fields.<field>`, `.input.help.<field>`
- `integrations.<name>.description`, `.configuration.fields.<field>`, `.configuration.help.<field>`, `.views.<view>`
- `connections.<type>.title`, `.description`; `secrets.<NAME>.label`, `.description`
- `notifications.<name>.title`, `.description`; `component.<name>` for shared UI

## Texts people write in records

- Mark with `translate: true` a plain text that colleagues who read another language need. Leave out names, codes, addresses and any text that decides or proves something in its own words. It is refused on a unique text, and in a workspace with one language.
- The platform translates it after the save, without touching the revision or history, and again when it changes. Tables, boards, forms and text search handle both languages by themselves.
- In your own markup show it with `ctx.text(row, '<field>')`, from a read that selects the field. The row's own value is always the original: copy, export, compare, sort and filter by that one.
- Translating has its own monthly limit. Past it new texts stay as written until the next month.
