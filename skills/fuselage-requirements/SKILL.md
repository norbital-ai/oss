---
name: fuselage-requirements
agent: true
authoring: true
description: Turn a vague business request into a build plan a stakeholder can confirm, and say what the platform can do itself, what needs a third party and what it cannot do.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

The output is a plan that a non-technical person can read, correct and sign, with the implementation decisions underneath.

1. **Elicit.** Read the workspace and the supplied context first. Ask only for missing facts that change the result: `references/elicitation-questions.md`.
2. **Decompose.** Restate the request in business terms. List its sub-functions by verb, each one sentence with a named person and an outcome that can be verified alone. Check whether an existing model, state, view or rule already serves one before proposing anything new.
3. **Classify each sub-function**, never the whole request, with `references/feasibility.md`. One mediated or excluded row does not sink the others.
   - **native:** built from Fuselage alone. Promise it.
   - **mediated:** part belongs to a third party. Name what Fuselage does, what the third party does, where they meet, and what survives an outage.
   - **not appropriate:** outside the platform. Name the alternative.
   - **certified**, beside native or mediated: the workspace runs the process, but only a provider or regulator makes the output valid. Promise the workflow, the computation, the audit trail and the handoff, never the certification.
4. **Check the bounds.** Compare peak memory, operations and stored bytes with their limits, each on its own. Decline on the first one that decides.
5. **Map.** Match each outcome to a construction in `references/primitive-mapping.md`, checked against the pinned types and current grants.
6. **Draw the boundary.** Write down what the plan excludes and what the first version leaves out, in business terms.
7. **Write** with the relevant parts of `references/plan-template.md`. Express acceptance in the person's words, recovery, bulk intake and refusal included.
8. **Hand off.** For screens, plan with `product-ux` and trace one task on desktop and phone through success, recovery and return. Pass the confirmed flow, its acceptance checks and the verdicts to the author, who follows `fuselage-primer`.

## Trap words

| They say  | Ask                                                                |
| --------- | ------------------------------------------------------------------ |
| manage    | Which states does a record live through, and who moves it?         |
| track     | What statuses, and what must be provable later?                    |
| integrate | Which system owns the data, who reads, who writes?                 |
| report    | Which numbers, for whom, how often?                                |
| automate  | On what trigger, with what approval, what if it fails?             |
| dashboard | Which numbers, at what granularity, who may see them?              |
| approve   | Who approves, what happens before and after, is there an override? |
