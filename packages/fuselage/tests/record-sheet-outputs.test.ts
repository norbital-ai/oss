// @vitest-environment happy-dom
// A member holding an own-rows policy (the `default` query) and a broader one (a narrower named query) opens a row
// only the broader one grants in that policy's query: the shell's `?record=` sheet reads it, its permissions and its
// authored view through that query; a member holding only the broader one opens it so too. A member holding only the
// own-rows policy still cannot.
import './setup-happy-dom.ts';
import { randomUUID } from 'node:crypto';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, Result } from 'effect';
import { TestWorkspace } from '../../fuselage-cli/src/test/index.ts';
import { decode_projected_manifest } from '../src/engine/manifest.ts';
import { mount_shell } from '../src/shell/mount.ts';
import RegionRecordView from './support/region-record-view.svelte';

const manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {
			days: {
				description: 'A planned day',
				record_label: 'record.region',
				fields: { region: { kind: 'text' }, note: { kind: 'text', optional: true } }
			},
			remarks: {
				description: 'A remark on a day',
				record_label: 'record.text',
				fields: { text: { kind: 'text' } }
			}
		},
		relationships: { 'remarks.day': { to: 'days', inverse: 'remarks' } },
		exposures: {
			days: {
				queries: { default: { days: { fields: 'all' } }, board: { days: { fields: ['region'] } } },
				// a write reaches the remarks no query shows
				update: { columns: { days: ['region'], 'days.remarks': ['text'] } },
				delete: {}
			}
		},
		integrations: {},
		policies: {
			// own rows, read whole
			own: {
				audience: 'member',
				description: 'Own days',
				grants: { days: { queries: { default: { scopes: { days: { region: { eq: 'mine' } } } } } } }
			},
			// the crew's rows through the narrower board, deleted directly
			lead: {
				audience: 'member',
				description: 'Crew board',
				grants: {
					days: {
						queries: { board: { scopes: { days: { region: { eq: 'crew' } } } } },
						update: { columns: { days: ['region'] }, where: { region: { eq: 'crew' } } },
						delete: {}
					}
				}
			}
		},
		automations: {},
		apps: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);

const mine = randomUUID(),
	crew = randomUUID();
/** The member's own day and their crew's. */
const days = [
	{ id: mine, region: 'mine', note: 'own' },
	{ id: crew, region: 'crew', note: 'theirs' }
];

/** The record sheet's text for `id` as a member holding `policies`: the authored view, or the sheet's refusal. */
const opened = (policies: readonly string[], id: string) =>
	Effect.scoped(
		Effect.gen(function* () {
			const context = yield* Layer.build(
				TestWorkspace.layer({
					manifest,
					seed: { days },
					host: { public_url: location.origin, workspace: () => ({ name: 'Days', handle: 'days' }) }
				})
			);
			const t = Context.get(context, TestWorkspace);
			const team = randomUUID(),
				member = randomUUID();
			yield* t.db.write({
				text: `INSERT INTO sys_team (id, name, policies) VALUES ($1, 'Crew', ARRAY(SELECT jsonb_array_elements_text($2::jsonb)))`,
				params: [team, JSON.stringify(policies)]
			});
			yield* t.db.write({
				text: `INSERT INTO sys_user (id, email, name, kind, admin, team) VALUES ($1, 'lee@x.test', 'Lee', 'staff', false, $2)`,
				params: [member, team]
			});
			const cookie = yield* t.session(member);
			Object.defineProperty(window, 'fuselage_live_mode', {
				value: 'snapshot',
				configurable: true
			});
			history.replaceState(null, '', `/?record=days/${id}`);
			yield* Effect.addFinalizer(() =>
				Effect.sync(() => {
					Reflect.deleteProperty(window, 'fuselage_live_mode');
					history.replaceState(null, '', '/');
				})
			);
			const target = document.createElement('div');
			document.body.replaceChildren(target);
			const unmount = mount_shell(target, {
				manifest: { workspace: manifest.workspace, apps: manifest.apps },
				pages: {},
				representations: { days: () => Promise.resolve({ default: RegionRecordView }) },
				fetch: (input, init) => {
					const request = new Request(
						new URL(input instanceof Request ? input.url : String(input), location.origin),
						init
					);
					request.headers.set('cookie', cookie);
					return Effect.runPromise(t.handle(request));
				},
				open_stream: () => ({ onmessage: null, onerror: null, close() {} })
			});
			yield* Effect.addFinalizer(() => Effect.promise(unmount));
			// the sheet settles on the authored view (with its permissions read) or on its refusal
			return yield* Effect.promise(
				() =>
					new Promise<string>((resolve) => {
						const check = () => {
							const view = document.querySelector('[data-testid="authored-view"]')?.textContent;
							const text =
								view !== undefined && view.includes('delete true')
									? view
									: [...document.body.querySelectorAll('*')].some(
												(node) =>
													node.childElementCount === 0 &&
													node.textContent === 'Not found or no access'
										  )
										? 'Not found or no access'
										: null;
							if (text === null) return;
							observer.disconnect();
							resolve(text.trim());
						};
						const observer = new MutationObserver(check);
						observer.observe(document.body, {
							subtree: true,
							childList: true,
							characterData: true
						});
						check();
					})
			);
		})
	);

it.live(
	"a row only a broader policy grants opens in that policy's query; own rows alone do not reach it",
	() =>
		Effect.gen(function* () {
			expect(yield* opened(['own', 'lead'], crew)).toBe('crew, delete true');
			expect(yield* opened(['lead'], crew)).toBe('crew, delete true');
			expect(yield* opened(['own'], crew)).toBe('Not found or no access');
		})
);
