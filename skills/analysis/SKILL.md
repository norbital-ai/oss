---
name: analysis
agent: true
authoring: false
description: Protocol for analysing data and producing charts and reports.
---

1. Inspect the visible model and output. Prefer a server aggregate for totals, sums and groups. Bound any further processing to the required columns and pages in TypeScript.
2. Preserve units, currencies, time zones and granularity. Group incompatible measures separately (money by its currency); convert only with an explicit rate, time and source, keeping original values.
3. Define the unit of analysis, inclusion rule and time boundary. Track pages, groups and sources against the expected inventory. Follow continuations and count repeated evidence once by stable identity. Keep an unavailable figure distinct from zero. Compute further measures in `run_js` and reconcile against an independent aggregate over the same population. Explain missing coverage, exclusions and discrepancies before presenting a total.
4. Choose the output that answers the decision. A table helps look up exact values. A chart can show a trend or comparison. Use SVG from `run_js` for a chart file or `await tools.document(...)` for a report with tables and embedded charts.
5. State what the numbers show, the scope and missing data. Separate observations, calculations and interpretations.
6. Derive validity rules and exclusions from declared constraints, the task or supplied evidence. Flag an unverified anomaly without silently correcting it or excluding it from the analysis.
7. Label partial results and reconcile exported rows and totals after reopening the file. For Excel-compatible CSV include the UTF-8 BOM.
