import { describe, expect, it } from 'vitest';
import {
	attachPolicyNarrowing,
	rebindPolicyNarrowing,
	type RuntimeNarrowingConfig
} from '../src/page/policy-narrowing.ts';

describe('attachPolicyNarrowing & page_context ui preservation', () => {
	const cfg: RuntimeNarrowingConfig = {
		policies: ['sales'],
		effectiveAdmin: false,
		catalog: {
			orders: {
				label: ['Orders'],
				fields: {},
				create: { columns: ['party'] },
				update: { columns: ['party'] }
			}
		},
		readCatalog: { queries: { orders: { default: {} } } },
		automations: { send_quote: {} }
	};

	it('preserves ui on shallow-copied contexts across match, for, with, and panels', () => {
		const base = attachPolicyNarrowing({ tag: 'base' }, cfg);
		const ui = { fuselage: { marker: 'live-fuselage' } };
		const spread = { ...base, ui };

		const matched = spread.match({ commercial: ['admin', 'sales'], logistics: ['logistics'] });
		expect(matched.kind).toBe('commercial');
		expect(matched.ctx.ui).toBe(ui);

		const forSales = spread.for('sales');
		expect(forSales?.ui).toBe(ui);

		const withQuery = spread.with({ query: { orders: 'default' } });
		expect(withQuery?.ui).toBe(ui);

		const panels = spread.panels({ main: ['sales'] });
		expect(panels).toHaveLength(1);
		expect(panels[0]?.ctx.ui).toBe(ui);
	});

	it('preserves ui after rebindPolicyNarrowing and chained narrowing calls', () => {
		const base = attachPolicyNarrowing({ actor: { kind: 'member', id: 'u1' } }, cfg);
		const ui = { fuselage: { marker: 'shell-ui' } };
		const ctx = rebindPolicyNarrowing(base, { ...base, ui });

		const matched = ctx.match({ commercial: ['admin', 'sales'], logistics: ['logistics'] });
		expect(matched.ctx.ui).toBe(ui);
		expect(matched.ctx.for('sales')?.with({ query: { orders: 'default' } })?.ui).toBe(ui);
		expect(ctx.panels({ main: ['sales'] })[0]?.ctx.ui).toBe(ui);

		const extended = rebindPolicyNarrowing(ctx, { ...ctx, extra: 42 });
		expect(extended.match({ commercial: ['admin', 'sales'] }).ctx.extra).toBe(42);
		expect(extended.match({ commercial: ['admin', 'sales'] }).ctx.ui).toBe(ui);
	});
});
