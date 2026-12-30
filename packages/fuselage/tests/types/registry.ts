// Literal names generated from the type corpus declarations; local declaration probes add their named shapes.
import type { Check, Verify } from '../../src/decl/verify.ts';

declare module '../../src/index.ts' {
	interface Names {
		apps: {
			sales: {
				title: 'Sales';
				description: 'Orders';
				icon: 'lucide:store';
				policies: readonly ['sales_rep', 'auditor'];
				pages: {
					overview: { title: 'Overview' };
					orders: { title: 'Orders'; section: 'Work' };
				};
			};
			portal: {
				title: 'Portal';
				description: 'Public portal';
				icon: 'lucide:life-buoy';
				audience: { public: readonly ['portal_visitor'] };
				pages: {
					tickets: { title: 'Tickets'; portal: true };
				};
			};
		};
		automations: {
			finish: {
				spec: {
					description: 'Fixture';
					input: {};
					output: { kind: 'text' };
					policies: readonly ['worker'];
				};
			};
			fail: {
				spec: {
					description: 'Fixture';
					input: {};
					output: { kind: 'text' };
					policies: readonly ['worker'];
				};
			};
			wait: {
				spec: {
					description: 'Fixture';
					input: { until: { kind: 'instant' } };
					output: { kind: 'text' };
					policies: readonly ['worker'];
				};
			};
			orders_submit: {
				spec: {
					description: 'Submit this order';
					input: { target: { kind: 'ref'; to: 'orders' } };
					policies: readonly ['worker'];
					starters: readonly ['sales_rep'];
				};
			};
			orders_renote: {
				spec: {
					description: 'Set a note on many orders';
					input: {
						ids: { kind: 'ref'; to: 'orders'; readonly many: true };
						note: { kind: 'text' };
					};
					output: { kind: 'int' };
					policies: readonly ['worker'];
					starters: readonly ['sales_rep'];
				};
			};
			order_lines_pay: {
				spec: {
					description: 'Pay';
					input: {
						p: {
							kind: 'union';
							by: 'method';
							arms: { card: { last4: { kind: 'text' } }; bank: { iban: { kind: 'text' } } };
						};
						split: { kind: 'record'; of: { kind: 'decimal'; scale: 2 } };
					};
					output: { kind: 'text' };
					policies: readonly ['worker'];
				};
			};
			order_lines_chase: {
				spec: {
					description: 'Chase the lines';
					input: {};
					policies: readonly ['worker'];
				};
			};
			customers_return_row: {
				spec: {
					description: 'One native row';
					input: {};
					output: { kind: 'row'; of: 'customers' };
					policies: readonly ['worker'];
				};
			};
			sweep: { spec: { description: 'x'; policies: readonly ['worker'] } };
			nightly: {
				spec: {
					description: 'Nightly order digest';
					policies: readonly ['worker'];
					starters: readonly ['sales_rep'];
					on: readonly [
						{
							cron: '0 2 * * *';
						}
					];
					output: {
						kind: 'int';
					};
				};
			};
			follow_up: {
				spec: {
					description: 'Chase an order three days after it is placed';
					policies: readonly ['worker'];
					input: {
						ids: { kind: 'ref'; to: 'orders'; readonly many: true };
					};
					retry: {
						attempts: 3;
						backoff: '1min';
					};
					concurrency: {
						max: 1;
					};
				};
			};
			render: {
				spec: {
					description: 'Render an order confirmation';
					policies: readonly ['worker'];
					input: {
						order: {
							kind: 'ref';
							to: 'orders';
						};
					};
					output: {
						kind: 'file';
						accept: readonly ['application/pdf'];
						max: '5MiB';
					};
				};
			};
			inbound_hook: {
				spec: {
					description: 'Payment provider callback';
					policies: readonly ['worker'];
					input: {
						order: {
							kind: 'text';
						};
					};
				};
			};
			body: {
				spec: {
					description: 'x';
					policies: readonly ['worker'];
					input: {
						n: {
							kind: 'int';
						};
					};
					output: {
						kind: 'text';
					};
				};
			};
			trig: {
				spec: {
					description: 'x';
					policies: readonly ['worker'];
				};
			};
		};
		exposures: {
			customers: {
				queries: {
					default: {
						customers: { fields: 'all' };
					};
					directory: { customers: { fields: readonly ['name', 'tier'] } };
				};
				create: {
					columns: { customers: readonly ['name', 'email', 'tier'] };
					filled: { customers: readonly ['name'] };
					transform: true;
				};
				update: {
					columns: { customers: readonly ['name', 'email', 'tier', 'tags'] };
				};
				delete: {};
				erase: { fields: readonly ['name', 'email', 'tags'] };
				syncs: {
					crm: {
						with: 'erp';
						read: true;
						write: true;
					};
				};
			};
			orders: {
				queries: {
					default: {
						orders: { fields: 'all' };
						'orders.customer': { fields: readonly ['name', 'tier'] };
						'orders.lines': { fields: 'all' };
					};
					logistics: {
						orders: { fields: readonly ['number', 'status', 'customer'] };
						'orders.lines': { fields: readonly ['item', 'qty'] };
					};
				};
				create: {
					columns: {
						orders: readonly ['customer', 'note', 'due'];
						'orders.lines': readonly ['item', 'qty', 'price'];
					};
					filled: { orders: readonly ['note'] };
					transform: true;
					effect: true;
				};
				update: {
					columns: {
						orders: readonly ['status', 'note', 'due', 'placed_at'];
						'orders.lines': readonly ['item', 'qty', 'price'];
					};
					transform: true;
					effect: true;
				};
				delete: { effect: true };
				syncs: {
					ledger: {
						with: 'kingdee';
						write: true;
					};
					sheet: {
						with: 'file';
						parser: readonly [
							'xlsx',
							'csv',
							{
								type: 'application/vnd.ms-excel';
								extensions: readonly ['.xls'];
							}
						];
						schema: {
							customer: {
								kind: 'text';
							};
							note: {
								kind: 'text';
								optional: true;
							};
						};
						context: {
							since: {
								kind: 'date';
							};
						};
						read: true;
						write: true;
					};
				};
			};
			order_lines: {
				queries: {
					default: {
						order_lines: { fields: 'all' };
					};
				};
			};
			notices: {
				queries: {
					default: {
						notices: { fields: 'all' };
					};
				};
				syncs: {
					mail: {
						with: 'support_mail';
						read: true;
					};
				};
			};
			notice_notes: {
				queries: {
					default: {
						notice_notes: { fields: 'all' };
					};
				};
				create: {
					columns: { notice_notes: readonly ['notice', 'note'] };
				};
				update: {
					columns: { notice_notes: readonly ['note'] };
				};
				syncs: {
					sheet: {
						with: 'file';
						parser: readonly ['csv'];
						schema: {
							code: {
								kind: 'text';
							};
							note: {
								kind: 'text';
							};
						};
						context: {
							notice: {
								kind: 'ref';
								to: 'notices';
							};
						};
						read: true;
						write: true;
					};
				};
			};
			sites: {
				queries: {
					default: {
						sites: {
							fields: readonly ['name', 'location', 'customer', 'open', 'rating', 'checklist'];
						};
					};
					summary: { sites: { fields: readonly ['name', 'open'] } };
				};
				update: {
					columns: { sites: readonly ['name', 'location'] };
				};
			};
			products: {
				queries: {
					default: {
						products: { fields: 'all' };
					};
					sourced: {
						products: { fields: readonly ['name', 'source'] };
						'products.source': { fields: readonly ['name', 'state', 'status'] };
					};
				};
				update: {
					columns: { products: readonly ['commission_factor'] };
				};
				syncs: {
					ledger: {
						with: 'kingdee';
						read: true;
					};
				};
			};
			entries: {
				queries: {
					default: {
						entries: { fields: 'all' };
					};
				};
				update: {
					columns: { entries: readonly ['filed'] };
				};
				syncs: {
					calendar: {
						with: 'calendar';
						partitions: 'calendars';
						read: true;
					};
				};
			};
		};
		custom_fields: {
			rating: {
				spec: {
					description: 'A score with an optional note';
					shape: {
						kind: 'object';
						fields: {
							score: {
								kind: 'int';
								min: 1;
								max: 5;
							};
							note: {
								kind: 'text';
								optional: true;
							};
						};
					};
				};
			};
			variant: {
				spec: {
					description: 'x';
					shape: {
						kind: 'union';
						by: 'type';
						arms: {
							a: {
								n: {
									kind: 'int';
								};
							};
							b: {
								s: {
									kind: 'text';
								};
							};
						};
					};
				};
			};
			scalar_variant: {
				spec: {
					description: 'x';
					shape: {
						kind: 'object';
						fields: {
							value: {
								kind: 'union';
								of: readonly [
									{
										kind: 'bool';
									},
									{
										kind: 'number';
									},
									{
										kind: 'text';
									}
								];
							};
						};
					};
				};
			};
		};
		host_tools: {
			browser: true;
		};
		integrations: {
			erp: {
				spec: {
					description: 'The ERP API.';
					driver: 'http';
					configuration: {
						base_url: {
							kind: 'text';
							format: 'url';
						};
						room: {
							kind: 'text';
							default: 'general';
						};
						topic: {
							kind: 'text';
							optional: true;
						};
						mute: {
							kind: 'bool';
							optional: true;
							default: false;
						};
					};
					credential: {
						token: {
							kind: 'text';
						};
						signing_secret: {
							kind: 'text';
						};
					};
					http: {
						base_url: 'base_url';
						auth: {
							bearer: 'token';
						};
					};
					webhook: {
						verify: {
							scheme: 'standard';
							secret: 'signing_secret';
						};
					};
					rate: '10/s';
				};
			};
			kingdee: {
				spec: {
					description: 'An accounting database.';
					driver: 'sqlserver';
					credential: {
						connection: {
							kind: 'text';
						};
					};
					configuration: {
						max_lag_minutes: {
							kind: 'int';
							min: 1;
							default: 15;
						};
						databases: {
							kind: 'text';
							many: true;
							default: readonly [];
						};
					};
				};
			};
			support_mail: {
				spec: {
					description: 'The support mailbox.';
					driver: 'email';
				};
			};
			calendar: {
				spec: {
					description: "A member's calendar.";
					driver: 'calendar';
					scope: 'personal';
					oauth: {
						client: 'CALENDAR_CLIENT';
						secret: 'CALENDAR_SECRET';
					};
					configuration: {
						calendars: {
							kind: 'text';
							many: true;
							default: readonly [];
						};
					};
				};
			};
		};
		layers: {
			orders: { 'orders.customer': 'customers'; 'orders.lines': 'order_lines' };
			products: { 'products.source': 'sys_integration' };
		};
		models: {
			customers: {
				description: 'Buyers';
				record_label: 'record.name';
				computed: {
					name_upper: {
						kind: 'text';
						expr: {
							upper: {
								field: 'name';
							};
						};
					};
					email_lower: {
						kind: 'text';
						expr: {
							lower: {
								field: 'email';
							};
						};
					};
					email_label: {
						kind: 'text';
						expr: {
							concat: readonly [
								{
									field: 'email';
								},
								' contact'
							];
						};
					};
					email_default: {
						kind: 'text';
						expr: {
							coalesce: readonly [
								{
									field: 'email';
								},
								'unknown'
							];
						};
					};
					email_chain: {
						kind: 'text';
						expr: {
							upper: {
								field: 'email_lower';
							};
						};
					};
				};
				fields: {
					name: {
						kind: 'text';
					};
					email: {
						kind: 'text';
						format: 'email';
						optional: true;
					};
					tier: {
						kind: 'enum';
						values: readonly ['basic', 'gold'];
						default: 'basic';
					};
					tags: {
						kind: 'text';
						many: true;
						optional: true;
					};
					order_count: {
						kind: 'count';
						of: 'orders';
					};
				};
				search: {
					text: readonly ['name'];
				};
			};
			orders: {
				description: 'Sales orders';
				record_label: "[record.number, record.customer].filter(x, x != null && x != '').join(' · ')";
				indexes: readonly [{ on: readonly ['customer'] }, { on: readonly ['due'] }];
				computed: {
					due_soon: {
						kind: 'date';
						expr: {
							plus_days: readonly [
								{
									field: 'due';
								},
								-7
							];
						};
					};
				};
				check: {
					has_customer: {
						customer: {
							is_null: false;
						};
					};
				};
				fields: {
					number: {
						kind: 'seq';
						pattern: 'SO-{0000}';
					};
					status: {
						kind: 'state';
						initial: 'draft';
						states: {
							draft: {
								to: readonly ['submitted'];
							};
							submitted: {
								to: readonly ['ordered', 'draft'];
							};
							ordered: {};
						};
					};
					note: {
						kind: 'text';
						optional: true;
					};
					due: {
						kind: 'date';
						optional: true;
					};
					placed_at: {
						kind: 'instant';
						optional: true;
					};
					total: {
						kind: 'sum';
						of: 'lines.amount';
						where: {
							qty: {
								gt: 0;
							};
						};
					};
					line_count: {
						kind: 'count';
						of: 'lines';
					};
					colour: {
						kind: 'vector';
						dim: 3;
						metric: 'l2';
						optional: true;
					};
				};
				search: {
					text: readonly ['note'];
					indexes: {
						by_colour: {
							description: 'Orders of a similar colour';
							dim: 3;
							metric: 'l2';
							input: {
								lab: {
									kind: 'vector';
									dim: 3;
									metric: 'l2';
								};
							};
							field: 'colour';
							candidates: 4;
							rerank: true;
						};
					};
				};
			};
			order_lines: {
				description: 'Lines of an order';
				record_label: 'record.item';
				computed: {
					amount: {
						kind: 'money';
						expr: {
							round: readonly [
								{
									times: readonly [
										{
											field: 'price';
										},
										{
											field: 'qty';
										}
									];
								},
								2
							];
						};
					};
				};
				fields: {
					item: {
						kind: 'text';
					};
					qty: {
						kind: 'decimal';
						scale: 3;
					};
					price: {
						kind: 'money';
					};
				};
			};
			notices: {
				description: 'Supplier notices mirrored from the inbox';
				record_label: 'record.subject';
				key: readonly ['inbox', 'message_id'];
				fields: {
					message_id: {
						kind: 'text';
					};
					subject: {
						kind: 'text';
					};
					received_at: {
						kind: 'instant';
					};
				};
				search: {
					text: readonly ['subject'];
					semantic: {
						fields: readonly ['subject'];
						model: 'text_small';
						dim: 1536;
					};
				};
			};
			notice_notes: {
				description: 'What we add about a notice';
				record_label: 'record.notice';
				key: readonly ['notice'];
				fields: {
					note: {
						kind: 'text';
					};
				};
			};
			sites: {
				description: 'Customer sites';
				record_label: 'record.name';
				no_overlap: readonly [
					{
						key: readonly ['name'];
						period: 'open';
					}
				];
				fields: {
					name: {
						kind: 'text';
						max: 120;
					};
					zone: {
						kind: 'text';
						format: 'zone';
					};
					notes: {
						kind: 'text';
						format: 'markdown';
						optional: true;
					};
					location: {
						kind: 'point';
						optional: true;
					};
					open: {
						kind: 'period';
						of: 'date';
					};
					opens_at: {
						kind: 'time';
						optional: true;
					};
					slot: {
						kind: 'int';
						default: 1800;
					};
					photos: {
						kind: 'file';
						accept: readonly ['image/*'];
						max: '5MiB';
						many: true;
						optional: true;
					};
					checklist: {
						kind: 'json';
						shape: {
							kind: 'object';
							fields: {
								item: {
									kind: 'text';
								};
								done: {
									kind: 'bool';
								};
							};
							readonly many: true;
						};
					};
					rating: {
						kind: 'custom';
						of: 'rating';
						optional: true;
					};
					budget: {
						kind: 'money';
						currency: 'EUR';
						optional: true;
					};
				};
			};
			products: {
				description: 'Products from the ledger';
				record_label: 'record.name';
				key: readonly ['source', 'external_code'];
				fields: {
					external_code: {
						kind: 'text';
					};
					name: {
						kind: 'text';
					};
					active: {
						kind: 'bool';
						default: true;
					};
					price: {
						kind: 'decimal';
						scale: 2;
						optional: true;
					};
					commission_factor: {
						kind: 'decimal';
						scale: 4;
						optional: true;
					};
				};
			};
			entries: {
				description: "Calendar entries mirrored from members' calendars";
				record_label: 'record.subject';
				key: readonly ['account', 'calendar_id', 'external_id'];
				fields: {
					calendar_id: {
						kind: 'text';
					};
					external_id: {
						kind: 'text';
					};
					subject: {
						kind: 'text';
					};
					event_status: {
						kind: 'enum';
						values: readonly ['confirmed', 'tentative', 'cancelled'];
					};
					filed: {
						kind: 'bool';
						default: false;
					};
				};
			};
		};
		policies: {
			sales_rep: {
				audience: 'member';
				description: 'Sell to our customers';
				grants: {
					orders: {
						queries: {
							default: { history: true; where: { owner: { eq: { var: 'actor.id' } } } };
						};
						create: {
							columns: {
								orders: readonly ['customer', 'note'];
								'orders.lines': readonly ['item', 'qty'];
							};
							verdict: true;
						};
						update: {
							columns: { orders: readonly ['status', 'note'] };
							verdict: true;
							moves: { status: readonly ['draft->submitted', 'submitted->draft'] };
						};
						delete: { verdict: true };
					};
					customers: {
						queries: {
							directory: {
								where: { orders: { some: { owner: { eq: { var: 'actor.id' } } } } };
							};
						};
						update: {};
					};
					notices: { queries: { default: {} } };
					sites: {
						queries: {
							summary: {
								where: { customer: { eq: { var: 'actor.party' } } };
							};
						};
					};
					sys_user: {
						queries: { directory: { where: { team: { in: { var: 'actor.team_tree' } } } } };
					};
				};
				tools: readonly ['browser'];
			};
			// reads the narrow logistics query of every order
			auditor: {
				audience: 'member';
				description: 'Audit orders';
				grants: {
					orders: { queries: { logistics: {} } };
				};
			};
			portal_visitor: {
				audience: 'visitor';
				description: 'Public portal visitor';
				grants: {
					customers: { queries: { directory: { where: { tier: { eq: 'gold' } } } } };
				};
			};
			worker: {
				audience: 'system';
				description: 'Background automation worker';
				grants: {
					orders: { queries: { default: {} }; create: {}; update: {}; delete: {} };
					customers: { queries: { default: {} }; create: {}; update: {} };
					notices: { queries: { default: {} } };
					sites: { queries: { default: {} } };
					sys_user: { queries: { default: {} } };
					sys_invitation: { queries: { default: {} } };
				};
				tools: readonly ['browser'];
			};
		};
		relationships: {
			'customers.hotline': {
				to: 'sys_integration';
				optional: true;
				where: {
					integration: {
						eq: 'whatsapp';
					};
				};
			};
			'orders.customer': {
				to: 'customers';
				inverse: 'orders';
			};
			'orders.owner': {
				to: 'sys_user';
				optional: true;
				default: {
					var: 'actor.id';
				};
			};
			'orders.ledger': {
				to: 'sys_integration';
				optional: true;
				where: {
					integration: {
						eq: 'kingdee';
					};
				};
			};
			'order_lines.order': {
				to: 'orders';
				inverse: 'lines';
				owned: true;
			};
			'notices.inbox': {
				to: 'sys_integration';
				where: {
					integration: {
						eq: 'support_mail';
					};
				};
			};
			'notice_notes.notice': {
				to: 'notices';
				inverse: 'notes';
				owned: true;
			};
			'notice_notes.integration': {
				to: 'sys_integration';
				optional: true;
			};
			'sites.customer': {
				to: 'customers';
				optional: true;
				on_delete: 'set_null';
				inverse: 'sites';
				where: {
					tier: {
						eq: 'gold';
					};
				};
			};
			'products.source': {
				to: 'sys_integration';
				where: {
					integration: {
						eq: 'kingdee';
					};
				};
			};
			'entries.account': {
				to: 'sys_integration';
				where: {
					integration: {
						eq: 'calendar';
					};
				};
			};
		};
		secrets: {
			ERP_URL: {
				label: 'ERP base URL';
			};
			ERP_TOKEN: {
				label: 'ERP API token';
			};
			HOOK_SECRET: {
				label: 'Webhook signing secret';
				description: 'Signs inbound webhooks.';
			};
			CALENDAR_CLIENT: {
				label: 'Calendar OAuth client';
			};
			CALENDAR_SECRET: {
				label: 'Calendar OAuth secret';
			};
		};
		messages: {
			'errors.refused': 'This change is not allowed.';
			'errors.short': 'Only {have} of {need} {item} are in stock.';
			'errors.shape': 'Give { name, value } objects: {detail}';
			'errors.braces': 'Write {} or { name, value }.';
		};
		skills: {
			quoting: true;
		};
		workspace: {
			tz: 'Asia/Singapore';
			locale: 'en-SG';
			currency: 'SGD';
			apps: readonly ['sales', 'portal'];
			ai: {
				embeddings: readonly ['text_small'];
			};
			convert: {
				to: readonly ['pdf', 'docx'];
			};
			csp: {
				connect: readonly ['https://huggingface.co'];
			};
		};
		pages: { sales: 'overview' | 'orders'; portal: 'tickets' };
		groups: { ops: 'sales' | 'portal' };
	}
}

export const __verify: Check<Verify> = true;
