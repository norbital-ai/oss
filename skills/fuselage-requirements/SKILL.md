---
agent: true
authoring: true
name: fuselage-requirements
description: Turn a vague business requirement into a concrete Norbital build plan a stakeholder can confirm.
license: MIT
metadata:
  package: '@norbital-ai/fuselage'
---

# Fuselage requirements

The output is a plan a non-technical person can read, correct and sign, with implementation decisions underneath.

## Protocol

1. **Elicit.** Resolve missing facts that change the result: people, transitions, numbers, triggers, outside systems and outputs. Read the workspace and supplied context first; ask only consequential questions, not a fixed questionnaire. Questions: `references/elicitation-questions.md`.
2. **Decompose.** List sub-functions by verb, each one sentence with a named person. Classify with `fuselage-feasibility`. Keep native and mediated rows; not-appropriate rows become explicit exclusions. Subtract before adding: check whether an existing model, state field, derived view or rule already serves the job before proposing a new model, page or control.
3. **Map.** Match each outcome to a declared operation, a reusable combination or a missing boundary. Check `references/primitive-mapping.md` against the pinned types and current grants. Separate what the machine derives from the single decision the person makes.
4. **Draw the boundary.** State what the plan excludes, in business terms. External systems of record stay external. Certified outputs go through certified channels. Version-1 cuts are written down. Each not-appropriate function names its alternative. Each mediated row names what Fuselage does, what the third party does, where they meet, and what survives an outage.
5. **Write.** Use the relevant parts of `references/plan-template.md`. Express acceptance in the person's words, including recovery, bulk intake and refusal. Ask only for consequential unresolved choices.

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

## Handoff

For UI, apply `product-ux` while planning. Trace one task on desktop and phone through success, recovery and return. Hand the confirmed flow and its acceptance checks to the author using `fuselage-primer`. Keep feasibility verdicts attached so a scope change is re-classified, not re-argued.
