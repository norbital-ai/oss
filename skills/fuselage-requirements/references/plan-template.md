# Plan template

Sections 1–8 are the stakeholder contract (business vocabulary; optional labelled build-notes line); 9–10 are for builders.

1. **Goal:** one paragraph — today, what changes, what done looks like.
2. **Who uses it:** role, job, may see, may change _(notes: policies, teams, approval checks, affiliation)_.
3. **What it manages:** things, non-derivable facts, states _(notes: model boundaries, inline values, effective periods, runtime config & versioning)_.
4. **How work flows:** numbered user steps + approvals _(notes: state edges, refusals, guarded writes, automations, approval routes)_.
5. **What people see:** role, app, primary mental object, what people supply (including bulk intake) vs. what the system computes/syncs, and how loops & exceptions close inline _(notes: apps, pages, modes/lenses/hubs, cadence/authority splits, representations, view choices)_.
6. **Numbers and rules:** money, quantities, rounding, tax, caps, rules _(notes: money, roll-ups, CEL/BigDecimal, checks — missing rules get invented wrong)_.
7. **What connects to it:** external system, owner, in/out, boundary _(notes: integrations, syncs, sealed credentials, retries)_.
8. **What it does not do:** exclusions + reasons _(notes: feasibility verdicts)_.
9. **Build order:** dependency-ordered milestones (default: foundation → workflows → numbers → external → rollout) with done criteria.
10. **Open questions:** only plan-changing facts, with who can answer.

Close by asking if it matches; changes to 1–8 require re-confirmation.
