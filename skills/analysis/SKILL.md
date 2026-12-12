---
name: analysis
agent: true
authoring: false
description: Protocol for analysing data and producing charts and reports.
---

1. A count is a read's total. A sum, average or group is one `await tools.read(...)` with aggregate inside `run_js`. Read rows only for what those cannot give. Call direct `describe_workspace` (for only the relevant models) alongside `run_js` batching initial `await tools.read(...)`/aggregate calls; filter `ref` fields by id (`{ eq }` / `{ in }`) or `{ is: { ... } }`, never dotted target paths, and check each model's permitted `output` name from `describe_workspace` before reading. If a workspace policy or brief forbids the caller from viewing requested data (e.g. restricted lab recipes), refuse immediately without grepping workspace source files.
2. Preserve units, currencies, time zones and granularity. Group incompatible measures separately (money by its currency); convert only with an explicit rate, time and source, keeping original values.
3. Define the unit of analysis, inclusion rule and time boundary. Track pages, groups and sources against the expected inventory. Follow continuations and count repeated evidence once by stable identity. Keep an unavailable figure distinct from zero. Compute further measures in `run_js` and reconcile against an independent aggregate over the same population. Explain missing coverage, exclusions and discrepancies before presenting a total.
4. Choose the output that answers the decision. A table helps look up exact values. A chart can show a trend or comparison. Use SVG from `run_js` for a chart file or `await tools.document(...)` for a report with tables and embedded charts.
5. State what the numbers show, the scope and missing data. Separate observations, calculations and interpretations.
6. Derive validity rules and exclusions from declared constraints, the task or supplied evidence. Flag an unverified anomaly without silently correcting it or excluding it from the analysis.
7. Never deliver placeholder rows ("Pending research", "TBD", "not yet assessed") as finished output — complete the work or confirm scope first. Prefix generated CSV downloads with a UTF-8 BOM (`\uFEFF`) so Excel renders non-ASCII text without mojibake.
