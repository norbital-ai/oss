Structure isomorphic business rules in pure zero-runtime-dep services under `src/service/<domain>/+service.ts`, beside colocated formal verification specs `src/service/<domain>/+verify.tla.ts` (or `+*.verify.tla.ts`, and cross-service `src/service/+*.verify.tla.ts`). Run `workspace_diagnose {}` (includes SQL & policy `EXPLAIN` proofs) and `workspace_verify {}` (manifest laws + bounded TLC model checking).

- Keep domain services (`src/service/<domain>/+service.ts`) free of `@norbital-ai/fuselage`, `effect`, or I/O runtime imports (`import type`, `@norbital-ai/fuselage/pure`, and `@norbital-ai/store/values-pure` are allowed) and free of `Date.now`, `new Date()`, `Math.random`, `Intl`, and `localeCompare`.
- Bound every exported action parameter in `+verify.tla.ts` to a finite literal union (`0 | 1 | 2`, `'draft' | 'approved'`, `boolean`).
- Directly import `./+service.ts` and invoke every exported value function across the sibling verification specs.
- Export zero-argument boolean invariants over mutable state variables; TLC checks every invariant across all reachable states and returns the shortest counterexample trace on failure.
- Prove sensitivity by injecting one reversible fault into `+service.ts`, verifying TLC catches it, then restoring and re-running `workspace_verify {}`.

```ts
// src/service/order_rules/+service.ts — pure zero-runtime-dep isomorphic service
export type OrderStatus = 'draft' | 'approved' | 'shipped' | 'cancelled';

export function reserveOrder(
	stock: number,
	reserved: number,
	qty: number
):
	| { readonly ok: true; readonly stock: number; readonly reserved: number }
	| { readonly ok: false } {
	if (qty <= 0 || stock < qty) return { ok: false };
	return { ok: true, stock: stock - qty, reserved: reserved + qty };
}
```

```ts
// src/service/order_rules/+verify.tla.ts — colocated formal verification spec
import { reserveOrder } from './+service.ts';

const TOTAL = 3;
let stock: 0 | 1 | 2 | 3 = 3;
let reserved: 0 | 1 | 2 | 3 = 0;

export function reserve(qty: 1 | 2) {
	const next = reserveOrder(stock, reserved, qty);
	if (next.ok) {
		stock = next.stock as 0 | 1 | 2 | 3;
		reserved = next.reserved as 0 | 1 | 2 | 3;
	}
}

export function release(qty: 1 | 2) {
	if (reserved >= qty) {
		reserved = (reserved - qty) as 0 | 1 | 2 | 3;
		stock = (stock + qty) as 0 | 1 | 2 | 3;
	}
}

export function stockConservation() {
	return stock >= 0 && reserved >= 0 && stock + reserved === TOTAL;
}
```
