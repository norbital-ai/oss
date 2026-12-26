---
name: analysis
agent: true
authoring: false
description: Protocol for analysing data and producing charts and reports.
---

1. Choose the models. The catalogue gives their fields and joins, the note [Looked up for this request] their contents. Prefer a server aggregate for totals, sums and groups; compute the rest in TypeScript from the required columns, whole tables at once (a read gives up to 10,000 rows, no paging helper).
2. Preserve units, currencies, time zones and granularity. Group incompatible measures separately (money by its currency); convert only with an explicit rate, time and source, keeping original values.
3. Work in two scripts. The first reads what decides the scope: counts, the distinct states and dates, a few rows. The second reads, computes every figure, reconciles it and draws the chart, and returns them together. Nothing carries over between scripts, so a third repeats the second: only for a wrong figure, never for looks.
4. Define the unit of analysis, inclusion rule and time boundary. On models that hold writes for approval, pass `as_of: 'approved'` for totals, charts and reports unless the user explicitly asks to include pending approval items. Track pages, groups and sources against the expected inventory. Follow continuations and count repeated evidence once by stable identity. Keep an unavailable figure distinct from zero. Compute further measures in `run_js` and reconcile against an independent aggregate over the same population. Explain missing coverage, exclusions and discrepancies before presenting a total.
5. Choose the output that answers the decision. A table helps look up exact values. A chart can show a trend or comparison. Use a plain SVG from `run_js` for a chart file, its height computed from its rows, or `await ctx.convert.document({ markdown }, { to: 'pdf', name })` for a report with tables and embedded charts.
6. State what the numbers show, the scope and missing data. Separate observations, calculations and interpretations.
7. Derive validity rules and exclusions from declared constraints, the task or supplied evidence. Flag an unverified anomaly without silently correcting it or excluding it from the analysis.
8. Label partial results and reconcile exported rows and totals after reopening the file. Answer a request for an Excel file with a CSV that starts with the UTF-8 BOM, which Excel opens, and say it is a CSV. Do not build a workbook by hand.
