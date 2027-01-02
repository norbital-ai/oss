# Verification diagnostics

- `discover/service-without-verify`: add a `+verify.tla.ts` or `+<aspect>.verify.tla.ts` beside the service.
- `discover/verify-without-service`: add the sibling service, or move a spec that spans services to `src/service/+<name>.verify.tla.ts`.
- `verify/must-import-sibling-service`: import `./+service.ts`, or `./<domain>/+service.ts` from a spec that spans services.
- `verify/shadow-spec`: the spec restates the rule. Call the service's own function.
- `verify/unverified-service-export`: call every exported function across the sibling specs, or drop `export` from an internal helper.
- `verify/constant-invariant`: tie the invariant to a state variable.
- `verify/unbounded-param`: replace `number` or `string` with a finite literal union.
- `verify/impure-runtime-import`, `check/service-impure-import`, `check/service-nondeterministic`: move the import or the clock out of the service, as `references/service-architecture.md` says.
- `check/server-imports-lib`, `check/shared-logic-outside-service`: move the rule to the service and shared server steps to `io.ts`.
- `check/shell-complexity`: move the branching out of the callback, automation or `io.ts` into the service.
- `verify/vacuous-spec`: the spec reached one state only. Add an action that changes state.
- `verify/invariant-violated`: read the counterexample's steps, then fix the service, or the invariant if it states the rule wrongly.
- `verify/spec-failed`: the spec threw, an action threw, a function was never called, or it passed 50,000 states or 5 s. Fix the error it names, type the parameter as a finite union of one kind, or narrow the model.
- `verify/state-unreachable`: remove the dead state, or add the edge that leads to it.
- `verify/policy-state-trap`: add the edge to the owning policy's `update.moves`, or confirm that an automation owns that move.
- `verify/trigger-cycle`: narrow `verbs`, add `changed`, `where` or `enters`, or split the model written.
- `proof/sql`, `proof/policy-sql`, `proof/sql-answer`, `proof/sql-plan`, `proof/sql-write`: the compiled statement fails, or answers something other than the declaration says on made-up rows. Fix the query, policy or write it names.
- `proof/migration-rows`: a migration step removes rows or changes a column it does not name. Name the table in `-- step data:<table> (data)` and accept it, or correct the step.
