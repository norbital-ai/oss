Structure isomorphic business rules in pure zero-runtime-dep services under `src/service/<domain>/+service.ts`, beside colocated formal verification specs `src/service/<domain>/+verify.tla.ts` (or `+*.verify.tla.ts`, and cross-service `src/service/+*.verify.tla.ts`). Run `workspace_diagnose { path: '.' }` (includes SQL & policy `EXPLAIN` proofs) and `workspace_verify { spec: 'all' }` (manifest laws + bounded TLC model checking).

- Keep domain services (`src/service/<domain>/+service.ts`) free of `@norbital-ai/fuselage`, `effect`, or I/O runtime imports (`import type`, `@norbital-ai/fuselage/pure`, and `@norbital-ai/store/values-pure` are allowed) and free of `Date.now`, `new Date()`, `Math.random`, `Intl`, and `localeCompare`.
- Bound every exported action parameter in `+verify.tla.ts` to a finite literal union (`0 | 1 | 2`, `'draft' | 'approved'`, `boolean`); the state itself is plain `let`s. An action that may not happen returns without a change: one that throws fails the spec. A cast (`as`) or `!` fails the check here as everywhere.
- Directly import `./+service.ts` and invoke every exported value function across the sibling verification specs.
- Export zero-argument boolean invariants over mutable state variables; TLC checks every invariant across all reachable states and returns the shortest counterexample trace on failure.
- Prove sensitivity by injecting one reversible fault into `+service.ts`, verifying TLC catches it, then restoring and re-running `workspace_verify { spec: 'all' }`.

```ts
// src/service/<domain>/+service.ts
export type Reserved =
	{ readonly ok: true; readonly stock: number; readonly reserved: number } | { readonly ok: false };

export function reserve(stock: number, reserved: number, quantity: number): Reserved {
	if (quantity <= 0 || stock < quantity) return { ok: false };
	return { ok: true, stock: stock - quantity, reserved: reserved + quantity };
}
```

```ts
// src/service/<domain>/+verify.tla.ts
import { reserve } from './+service.ts';

const TOTAL = 3;
let stock = TOTAL;
let reserved = 0;

export function take(quantity: 0 | 1 | 2) {
	const next = reserve(stock, reserved, quantity);
	if (next.ok) {
		stock = next.stock;
		reserved = next.reserved;
	}
}

export function nothingIsLost() {
	return stock >= 0 && reserved >= 0 && stock + reserved === TOTAL;
}
```
