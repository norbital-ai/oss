# Filters

A view's filter is a typed predicate over the model's fields and relations, the same `where` a query takes. The toolbar's
popover edits it, Norbius writes it from a description, and `FilterEditor` edits a saved one. All three use the engine's
filter catalogue, so a field, operator or relationship the viewer may not use is never offered.

| Scope            | In the editor                                    | Meaning                                                                               |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Prefilter        | A locked, read-only sentence marked “Always”     | The author's `where`. It always applies, and Clear all leaves it.                     |
| Condition        | One sentence whose words are the controls        | A typed comparison, or a check that needs no value                                    |
| Condition group  | An All, Any or None scope with indented children | Combines conditions on the same record                                                |
| Related records  | A record scope with indented children            | Some, none or every related record satisfies the conditions, or a count or total does |
| Single reference | A full field path in the field picker            | A field of a linked record; it changes no scope                                       |

## Composing a filter

- All conditions inside one related-record scope are about the same record. “An open order placed before September” is one
  scope; two scopes may match two different orders.
- None and Every are true when there are no related records. Add Some when the rule needs at least one.
- A relationship condition decides which parents qualify. To choose which children a nested read returns, filter that read.
- Changing a field or operator keeps a compatible value and clears only an incompatible one. Several choices never become
  one by themselves. Choosing another relationship starts a new scope.

## Limits

The editor reaches a linked record's fields across at most two relations, and the fields inside a declared inline object,
record or variant. An inline list, or JSON with no declared shape, can only be compared by what it contains. For
anything deeper, give the model a computed field, a roll-up or a named output, or read it in the page with `ctx.query`.

A clause the catalogue cannot check is dropped with a notice, never sent unchecked.
