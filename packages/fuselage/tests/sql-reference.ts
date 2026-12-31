// The reference workspace every statement case is described against (`sql-statements.test.ts`): the write fixture's
// models, with what the engine's own statements also branch on: a translated text, a pure search index, and a sync
// that reads and writes through an integration.
import type { EngineManifest } from '../src/engine/manifest.ts';
import { required } from './support/required.ts';
import { manifest } from './write-fixture.ts';

const orders = required(manifest.models['orders']);

export const reference: EngineManifest = {
	...manifest,
	workspace: { ...manifest.workspace, languages: ['en', 'zh'] },
	models: {
		...manifest.models,
		orders: {
			...orders,
			fields: { ...orders.fields, note: { kind: 'text', optional: true, translate: true } },
			search: {
				text: ['title'],
				indexes: {
					meaning: {
						description: 'Meaning',
						dim: 3,
						metric: 'cosine',
						input: { title: { kind: 'text' } },
						candidates: 1
					}
				}
			}
		}
	},
	exposures: {
		...manifest.exposures,
		orders: {
			...required(manifest.exposures['orders']),
			syncs: { erp: { with: 'erp', policies: [], read: true, write: true } }
		}
	},
	integrations: {
		erp: {
			description: 'ERP',
			driver: 'http',
			http: { base_url: 'https://erp.example' },
			webhook: { verify: { scheme: 'standard', secret: 'token' } }
		}
	}
};
