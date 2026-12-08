---
name: analysis
agent: true
authoring: false
description: Protocol for analysing data and producing charts and reports.
---

1. A count is a read's total. A sum, average or group is one `await tools.read(...)` with aggregate inside `run_js`. Read rows only for what those cannot give. Call direct `describe_workspace` (for only the relevant models) alongside `run_js` batching initial `await tools.read(...)`/aggregate calls; filter `ref` fields by id (`{ eq }` / `{ in }`) or `{ is: { ... } }`, never dotted target paths, and check each model's permitted `output` name from `describe_workspace` before reading. If a workspace policy or brief forbids the caller from viewing requested data (e.g. restricted lab recipes), refuse immediately without grepping workspace source files.
2. Preserve units, currencies, time zones and granularity. Group incompatible measures separately (money by its currency); convert only with an explicit rate, time and source, keeping original values.
3. Anything further runs in `run_js` over the `await tools.read(...)` rows; verify its totals against an aggregate.
4. A chart is an SVG file `run_js` returns. A report is `await tools.document(...)` inside `run_js`, with numbers as tables and each chart as a data-URI image.
5. State what the numbers show, the scope and missing data. Separate observations, calculations and interpretations.
6. Derive validity rules and exclusions from declared constraints, the task or supplied evidence. Flag an unverified anomaly without silently correcting it or excluding it from the analysis.
7. Never deliver placeholder rows ("Pending research", "TBD", "not yet assessed") as finished output — complete the work or confirm scope first. Prefix generated CSV downloads with a UTF-8 BOM (`\uFEFF`) so Excel renders non-ASCII text without mojibake.
