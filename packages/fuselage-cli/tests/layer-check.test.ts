// Layer compile gates (`fuselage check` rules `model/layer`, `access/layer`): a layer map's paths resolve through declared
// relations, at most `LAYER_MAX_DEPTH` deep, each with its parent; write layers are many-relations; a policy names only
// the queries, paths and columns its model declares. A mistyped `check` argument is the type corpus's gate
// (`tests/types/policy-layers.ts`).
import { describe, expect, it } from 'vitest';
import { checkAdvice, checkRules } from '../src/compiler/check/rules.ts';
import { LAYER_MAX_DEPTH } from '../../fuselage/src/decl/model.ts';
import type { EngineManifest } from '../../fuselage/src/engine/manifest.ts';

const base: EngineManifest = {
	needs: [],
	workspace: { tz: 'UTC', locale: 'en' },
	models: {
		nodes: {
			description: 'A tree node',
			record_label: 'record.name',
			fields: { name: { kind: 'text' } }
		},
		orders: {
			description: 'An order',
			record_label: 'record.number',
			fields: { number: { kind: 'text' }, total: { kind: 'sum', of: 'lines.amount' } }
		},
		order_lines: {
			description: 'A line',
			record_label: 'record.product',
			fields: { product: { kind: 'text' }, amount: { kind: 'decimal', scale: 2 } }
		},
		parties: {
			description: 'A party',
			record_label: 'record.name',
			fields: { name: { kind: 'text' }, credit_limit: { kind: 'decimal', scale: 2 } }
		},
		notes: {
			description: 'A note',
			record_label: 'record.body',
			fields: { body: { kind: 'text' } }
		}
	},
	relationships: {
		'nodes.parent': { to: 'nodes', inverse: 'children', optional: true },
		'orders.party': { to: 'parties', inverse: 'orders' },
		'order_lines.order': { to: 'orders', inverse: 'lines', owned: true },
		'notes.about': { to: ['orders', 'parties'], inverse: 'notes' }
	},
	exposures: {},
	integrations: {},
	policies: {},
	automations: {},
	apps: {},
	custom_fields: {},
	agent: { skills: {} }
};
const findings = (over: Partial<EngineManifest>) =>
	checkRules({ ...base, ...over }, { automations: [] }, (_role, name) => name)
		.filter((f) => f.code === 'model/layer' || f.code === 'access/layer')
		.map((f) => `${f.code} ${f.message}`);
const present = <A>(value: A | undefined): A => {
	if (value === undefined) throw new Error('Missing fixture part');
	return value;
};
const orders: EngineManifest['exposures'][string] = {
	queries: {
		default: {
			orders: { fields: ['number', 'total', 'party'] },
			'orders.party': { fields: ['name', 'credit_limit'] },
			'orders.lines': { fields: 'all' }
		},
		logistics: { orders: { fields: ['number'] }, 'orders.lines': { fields: ['product'] } }
	},
	create: { columns: { orders: ['number', 'party'], 'orders.lines': ['product', 'amount'] } },
	update: { columns: { orders: ['number'], 'orders.lines': ['amount'] } }
};

describe('layer maps at compile time (fuselage check)', () => {
	it('accepts a declared tree and a policy that filters its queries; a model without read is a layer, never a root', () => {
		expect(
			findings({
				exposures: { orders },
				policies: {
					rep: {
						audience: 'member',
						description: 'Rep',
						grants: {
							orders: {
								queries: {
									default: {
										scopes: {
											orders: { number: { ne: '' } },
											'orders.lines': { amount: { gt: 0 } }
										}
									},
									logistics: { scopes: { 'orders.lines': { product: { ne: '' } } } }
								},
								create: {
									columns: { orders: ['number'], 'orders.lines': ['product'] },
									verdict: true
								},
								update: { verdict: true }
							}
						}
					}
				}
			})
		).toEqual([]);
	});

	it(`refuses a ${LAYER_MAX_DEPTH + 1}th level and a path without its parent`, () => {
		const deep = Array.from({ length: LAYER_MAX_DEPTH + 1 }, (_, i) =>
			['nodes', ...Array.from({ length: i }, () => 'parent')].join('.')
		);
		const sixth = present(deep.at(-1));
		expect(sixth.split('.')).toHaveLength(LAYER_MAX_DEPTH + 1);
		expect(
			findings({
				exposures: {
					nodes: {
						queries: { default: Object.fromEntries(deep.map((path) => [path, { fields: 'all' }])) }
					}
				}
			})
		).toEqual([
			`model/layer nodes: queries.default: '${sixth}' is deeper than ${LAYER_MAX_DEPTH} levels`
		]);
		// the fifth level is the deepest a map may declare
		expect(
			findings({
				exposures: {
					nodes: {
						queries: {
							default: Object.fromEntries(
								deep.slice(0, -1).map((path) => [path, { fields: 'all' }])
							)
						}
					}
				}
			})
		).toEqual([]);
		expect(
			findings({
				exposures: {
					nodes: {
						queries: {
							default: { nodes: { fields: 'all' }, 'nodes.parent.parent': { fields: 'all' } }
						}
					}
				}
			})
		).toEqual([
			`model/layer nodes: queries.default: 'nodes.parent.parent' needs its parent layer 'nodes.parent'`
		]);
	});

	it('refuses an undeclared relation, an arc, a ref as a write layer, the parent FK and an unknown field', () => {
		const found = findings({
			exposures: {
				orders: {
					queries: {
						default: {
							orders: { fields: ['number', 'nope'] },
							'orders.customer': { fields: 'all' },
							'orders.notes': { fields: 'all' },
							'orders.notes.about': { fields: 'all' }
						}
					},
					create: {
						columns: {
							orders: ['number', 'total'],
							'orders.party': ['name'],
							'orders.lines': ['order', 'product']
						}
					}
				}
			}
		});
		expect(found).toEqual(
			expect.arrayContaining([
				"model/layer orders: queries.default: orders.customer: 'customer' is no relation of orders",
				"model/layer orders: queries.default: orders.notes.about: 'about' is an arc (a ref to several models) and cannot be a layer",
				"model/layer orders: create: 'orders.party' is a ref; a write layer is a many-relation (its child rows)",
				"model/layer orders: queries.default: 'nope' is no field of orders (orders)",
				"model/layer orders: create: 'total' is no writable column of orders (orders)",
				"model/layer orders: create: orders.lines lists 'order', the key the engine sets from its parent row"
			])
		);
	});

	it('refuses a field of a named query the model lacks', () => {
		expect(
			findings({
				exposures: {
					orders: {
						...orders,
						queries: {
							default: { orders: { fields: ['number'] } },
							narrow: { orders: { fields: ['nope'] } }
						}
					}
				}
			})
		).toEqual(["model/layer orders: queries.narrow: 'nope' is no field of orders (orders)"]);
	});

	it('refuses a policy query, path or column the model does not declare, and a verb the model lacks', () => {
		expect(
			findings({
				exposures: {
					orders: { queries: orders.queries, create: present(orders.create) }
				},
				policies: {
					rep: {
						audience: 'member',
						description: 'Rep',
						grants: {
							orders: {
								queries: {
									default: { scopes: { orders: {}, 'orders.party.orders': {} } },
									logistics: { scopes: { 'orders.party': {} } },
									wholesale: {}
								},
								create: { columns: { orders: ['number', 'total'], 'orders.notes': ['body'] } },
								update: {}
							}
						}
					}
				}
			})
		).toEqual([
			"access/layer rep: orders: queries.default names 'orders.party.orders', which that query does not join",
			"access/layer rep: orders: queries.logistics names 'orders.party', which that query does not join",
			"access/layer rep: orders: grants query 'wholesale', which orders does not declare",
			"access/layer rep: orders: create orders admits 'total', which orders's create does not declare there",
			"access/layer rep: orders: create names 'orders.notes', which orders's create does not declare",
			'access/layer rep: orders: an update grant, but orders declares no update'
		]);
	});
	it('refuses an erase grant on a model that does not opt into erasure, and admits it on one that does', () => {
		expect(
			findings({
				exposures: {
					orders,
					parties: {
						queries: { default: { parties: { fields: 'all' } } },
						erase: { fields: ['name'] }
					}
				},
				policies: {
					clerk: {
						audience: 'member',
						description: 'Answers erasure requests',
						grants: {
							orders: { queries: { default: {} }, erase: {} },
							parties: { queries: { default: {} }, erase: {} }
						}
					}
				}
			})
		).toEqual([
			'access/layer clerk: orders: an erase grant, but orders declares no erase: only a model holding personal data a law may require erasing opts into it'
		]);
	});
	it('refuses a grant that cannot work: an undeclared move, a blind write, a create missing a required field', () => {
		const tickets: EngineManifest['exposures'][string] = {
			queries: { default: { tickets: { fields: 'all' } } },
			create: { columns: { tickets: ['title', 'note'] } },
			update: { columns: { tickets: ['note'] } },
			delete: {}
		};
		const models: EngineManifest['models'] = {
			...base.models,
			tickets: {
				description: 'A ticket',
				record_label: 'record.title',
				fields: {
					title: { kind: 'text' },
					note: { kind: 'text', optional: true },
					status: { kind: 'state', initial: 'open', states: { open: { to: ['done'] }, done: {} } }
				}
			}
		};
		expect(
			checkRules(
				{
					...base,
					models,
					exposures: { tickets },
					automations: {
						alone: { description: 'Alone', policies: ['blind'] },
						both: { description: 'Both', policies: ['blind', 'sound'] }
					},
					policies: {
						blind: {
							audience: 'system',
							description: 'Blind',
							grants: {
								tickets: {
									create: { columns: { tickets: ['note'] } },
									update: { moves: { status: ['open->done', 'done->open'], stage: ['a->b'] } },
									delete: {}
								}
							}
						},
						sound: {
							audience: 'system',
							description: 'Sound',
							grants: {
								tickets: {
									queries: { default: {} },
									create: { columns: { tickets: ['title'] } },
									update: { moves: { status: ['open->done'] } }
								}
							}
						}
					}
				},
				{ automations: [] },
				(_role, name) => name
			)
				.filter((f) => /^access\/(move|blind-write|create-required)$/.test(f.code))
				.map((f) => `${f.code} ${f.message}`)
		).toEqual([
			"access/move blind: tickets: moves.status lists 'done->open', which tickets does not declare",
			"access/move blind: tickets: moves names 'stage', which is not tickets's state field",
			"access/create-required blind: tickets: create leaves out 'title', which tickets requires; every create would be refused",
			'access/blind-write alone: update of tickets is granted, but no policy that grants it reads tickets; the write reaches no row',
			'access/blind-write alone: delete of tickets is granted, but no policy that grants it reads tickets; the write reaches no row',
			// the second policy reads and updates, so the pair reaches rows to update; neither that deletes reads
			'access/blind-write both: delete of tickets is granted, but no policy that grants it reads tickets; the write reaches no row'
		]);
	});
	it('notes a written field no granted query shows, and a model no policy reads', () => {
		const tickets: EngineManifest['exposures'][string] = {
			queries: {
				default: { tickets: { fields: 'all' } },
				brief: { tickets: { fields: ['title'] } }
			},
			update: { columns: { tickets: ['title', 'note'] } }
		};
		const models: EngineManifest['models'] = {
			...base.models,
			tickets: {
				description: 'A ticket',
				record_label: 'record.title',
				fields: { title: { kind: 'text' }, note: { kind: 'text', optional: true } }
			}
		};
		expect(
			checkAdvice(
				{
					...base,
					models,
					exposures: { tickets, notes: { queries: { default: { notes: { fields: 'all' } } } } },
					policies: {
						narrow: {
							audience: 'member',
							description: 'Narrow',
							grants: {
								tickets: {
									queries: { brief: {} },
									update: { columns: { tickets: ['title', 'note'] } }
								}
							}
						},
						wide: {
							audience: 'member',
							description: 'Wide',
							grants: {
								tickets: { queries: { default: {} }, update: { columns: { tickets: ['note'] } } }
							}
						}
					}
				},
				(_role, name) => name
			).map((f) => `${f.code} ${f.message}`)
		).toEqual([
			"access/unseen-field narrow: tickets: update admits 'note', which no query this policy grants shows",
			'access/unread notes: no policy reads this model; only an administrator sees its rows'
		]);
	});
});
