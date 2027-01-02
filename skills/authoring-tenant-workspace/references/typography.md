# Typography and colour

Pick a text role by what the text is. Each role sets its own size, weight, leading and colour.

- `text-metric`: figures and totals
- `text-heading`: the title of a surface, record, sheet, dialog or card
- `text-subhead`: a prominent heading inside one
- `text-overline`: the heading of a group, section or band
- `text-label`: the label of a control or field, never a figure or heading
- `text-meta`: times, counts, statuses and help
- `text-caption`: a note attached to something
- `text-body`: long reading
- `text-sm`, `text-xs`, `text-micro`, `text-tiny`: product text in the density its surface needs

1. Never add `font-*`, `leading-*`, `tracking-*` or `uppercase` to a role, or restate one that a kit component already sets.
2. Never use `font-bold`, `font-semibold`, `text-lg` and larger, `text-marketing-*`, an arbitrary `text-[…]`, text opacity, or a palette shade (`check/typography-tokens`).
3. Colour by semantic tokens: `surface-*`, `content-*`, `border-*`, `tone-*`, `text-brand-text`, `bg-brand-muted`. Never by `dark:` or a raw palette colour.
4. Use the monospaced face only for code, JSON, logs and ids.
5. Use Lucide through `<Icon>`, never a symbol character (`check/raw-unicode-icons`).
