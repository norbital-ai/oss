# Spec patterns

A spec module has three parts. `fuselage-contract` holds a minimal one in `starters/verify.md`.

1. **State:** top-level `let` variables holding plain values (booleans, small numbers, literal strings, flat arrays and records), never a `Map`, a `Set` or a class instance.
2. **Actions:** exported functions whose parameters are finite literal unions or booleans. Each calls the real service function and stores its answer. One that cannot happen in a state returns without a change: a throw fails the spec.
3. **Invariants:** exported functions with no parameters that answer a boolean about at least one state variable. Each is checked in every reachable state.

## Patterns

- **State machine:** hold the lifecycle fields and a revision as state, drive them through the service's transitions, and assert what must never be reachable.
- **Competing actors:** give two actors a stale snapshot each and interleave their commits against one shared revision. Assert that a stale write is always refused and that totals are conserved.
- **Conservation:** hold amounts in a few small integers. Assert that the buckets add up to the total and none goes below zero, across every order of reserve, release, split, void and adjust.
- **Stateful class:** keep its counters and flags as plain state, rebuild the real class from them inside a helper, and assert against its real methods.

## Keep the state space small

- Two actors and quantities of 0 to 3 find nearly every fault.
- Guard an action that changes nothing, so that counters and traces do not grow.
