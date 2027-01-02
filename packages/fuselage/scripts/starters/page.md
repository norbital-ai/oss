An app is its folder: `+app.ts` and one `+<page>.page.svelte` per page. Use message keys in `+app.ts` (`title`, `description`, `pages.<page>.title`) declared in `src/i18n/+messages.ts` (and `+<lang>.messages.ts` for extra languages). Always pass `{ctx}` to `<Table>`, `<Board>` and `<RecordShell>`:

```ts
// src/app/<app>/+app.ts
import { app } from '@norbital-ai/fuselage';

export default app({
	title: 'app.<app>.title',
	description: 'app.<app>.description',
	icon: 'lucide:<icon>',
	policies: ['<policy>'], // the member policies that open it; 'admin' in place of the list is administrators only
	pages: { <page>: { title: 'app.<app>.tab_<page>', icon: 'lucide:<icon>' } }
});
```

```svelte
<!-- src/app/<app>/+<page>.page.svelte -->
<script lang="ts">
	import type { AppPageContext } from '@norbital-ai/fuselage/page';
	import { Table } from '@norbital-ai/ui';
	import { AppShell } from '@norbital-ai/ui/layout';

	let { ctx }: { ctx: AppPageContext<'<app>', '<page>'> } = $props();
</script>

<AppShell
	icon="lucide:<icon>"
	title={ctx.t('app.<app>.tab_<page>')}
	description={ctx.t('app.<app>.description')}
>
	<Table {ctx} of="<model>" />
</AppShell>
```

Common UI props (each page wraps its own body in one `AppShell`):

- `<Table {ctx} of="<model>" where? order_by? columns? actions? toolbar? empty? on_open? fit_content? selection_matrix_aggregation? inline_edit? />` — `fit_content` fits a short table's columns to their values. 2D cell-matrix drag/Shift selection and TSV copy are always enabled on every table (browse-first single click still opens records; `inline_edit` stays opt-in). Pass explicit `selection_matrix_aggregation={{ <col>: sum_money('Total') }}` (using built-in exact `BigDecimal` hooks `sum_money`, `sum_quantity_by_unit`, `sum_number` from `@norbital-ai/ui`, or a custom `(cells, context) => ({ label, value })` / list / `null`) to render discrete matrix aggregations in the pagination footer — there is no implicit column summation. `actions` takes `RowAction<R>[]` (`{ label, confirm?, run(row) }`, where `run` returns an `Effect` or `void`).
- `<Board {ctx} of="<model>" by="<state_field>" card={['<f1>', '<f2>']} lanes? where? order_by? toolbar? on_open? />` — `card` is a tuple of ≤4 field names or a snippet `[{ row }]`.
- `<RecordForm {ctx} {view}>` in a `+representation.svelte`, holding `<Section icon="lucide:<icon>" title="...">`, `<Field {ctx} name="..." />` and child `<Table {ctx} of="<child>" where={{ <parent>: { eq: record.id } }} />` (see `starters/representation.md`); elsewhere `<RecordShell {ctx} of="<model>" id={row.id} />`.
- `<Button variant? size? onclick? disabled?>`, `<Badge>`, `<StateBadge>`, `<Tabs tabs={[{ name, title, body }]} bind:value />`, `<Sheet bind:open title="..." side? />`, `<Dialog.Root>`, `<Popover.Root>`, `<Tooltip>`, `<Combobox>`, `<Accordion.Root>`, `<EmptyState>`, `<PdfPreview bytes? url? title? filename? loading? error? height? />`.
- **Novel / custom interactive UIs:** wrap panels in `<Surface tone="card|subtle|muted|lane" padding="sm|md" radius="control">` with `@norbital-ai/ui/layout` (`Stack`, `Inline`, `Grid`, `Cluster`, `Bound`) and semantic tokens (`surface-*`, `content-*`, `border-*`, `tone-*`; zero `dark:` overrides or raw palette colors). **Never hand-roll UI behaviors** — compose custom interactive widgets from `@norbital-ai/ui/behaviors` (read `skill { name: 'fuselage-contract', file: 'behaviors.md' }` and `authoring-tenant-workspace` `references/behaviors-and-composition.md`).
- Live page reads, files & navigation: `const q = ctx.query.<model>({ name: '<query>', where?, order_by?, limit?, omit? })` — read `q.current?.rows ?? []`, `q.loading`, `q.error`; write with `ctx.update.<model>([...])`; start automations with `ctx.run('<automation>', input)`; fetch authorized file bytes with `ctx.file_bytes(file, { preview? })`; download bytes with `download_blob(bytes, { name, mime })`; open or prefill records with `open_record(model, id, { values?, on_created? })` (read in custom representations via `create_values()` and `on_created_callback()`).
