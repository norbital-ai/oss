// The guest fixture manifest and a native guest activation without a database.
import { Effect, Layer, Option, Result } from 'effect';
import { decode_projected_manifest } from '../../src/engine/manifest.ts';
import type { GuestProgram } from '@norbital-ai/host-api';
import { GuestConfig, GuestLive, type GuestOptions } from '../../src/engine/guest/runner.ts';
import { GuestIsolates } from '../../src/engine/ports.ts';
import { guests } from './guests.ts';
import { Activation, Manifest, Telemetry, type TelemetryShape } from '../../src/engine/services.ts';

export const fixture_manifest = Result.getOrThrow(
	decode_projected_manifest({
		workspace: { tz: 'UTC', locale: 'en' },
		models: {},
		relationships: {},
		exposures: {
			a: { queries: { default: { a: { fields: 'all' } } }, create: { columns: { a: [] } } },
			b: { queries: { default: { b: { fields: 'all' } } }, update: { columns: { b: [] } } },
			t: {
				queries: { default: { t: { fields: 'all' } } },
				create: { columns: { t: [] } }
			},
			jobs: { queries: { default: { jobs: { fields: 'all' } } }, update: { columns: { jobs: [] } } }
		},
		policies: {
			fixture: { audience: 'member', description: 'Guest fixture authority', grants: {} }
		},
		automations: {
			a: { description: 'a', policies: ['fixture'] },
			b: { description: 'b', policies: ['fixture'] }
		},
		integrations: {},
		apps: {},
		groups: {},
		custom_fields: {},
		agent: { skills: {} }
	})
);
/** A native guest activation without a database; tests supply the crossing host. */
export const guest_layer = (
	guest: GuestProgram,
	options: GuestOptions = {},
	events?: TelemetryShape['open'],
	isolates: Layer.Layer<GuestIsolates> = GuestIsolates.fromAbi(guests)
) =>
	GuestLive.pipe(
		Layer.provideMerge(isolates),
		Layer.provideMerge(
			Layer.mergeAll(
				Layer.succeed(GuestConfig, options),
				Layer.succeed(Manifest, fixture_manifest),
				Layer.succeed(Activation, {
					scope: 'test',
					epoch: '',
					release: 'test',
					public_url: 'http://localhost',
					guest: Option.some(guest)
				}),
				Layer.succeed(Telemetry, {
					open: events ?? (() => ({ emit: () => Effect.void }))
				})
			)
		)
	);
