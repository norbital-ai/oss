// The shell's handler as a host drives it: a request in, an answer out, whatever the request line says. Every facility is
// off and the workspace has no database, so what needs one is the failure the handler answers.
import { randomBytes } from 'node:crypto';
import * as BunCrypto from '@effect/platform-bun/BunCrypto';
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem';
import * as BunPath from '@effect/platform-bun/BunPath';
import { expect, it } from '@effect/vitest';
import { off } from '@norbital-ai/host-api';
import { images_port, keys_port, node_guests } from '@norbital-ai/host-api/node';
import { Clock, Effect, Layer, Option } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/http';
import { memory_audit } from '../../fuselage-cli/src/test/audit.ts';
import { RateWindows } from '../src/engine/access/rate.ts';
import { audit_from_abi } from '../src/engine/audit.ts';
import { EngineLive } from '../src/engine/host.ts';
import { make_identity_host } from '../src/engine/identity/session.ts';
import {
	Ai,
	Browser,
	Convert,
	DeadlinePort,
	Drivers,
	Files,
	Geo,
	GuestIsolates,
	Http,
	Images,
	Keys,
	Logs,
	Render,
	Transport,
	WebRead
} from '../src/engine/ports.ts';
import { TenantDb } from '../src/engine/db/tenant-db.ts';
import type { Authority } from '../src/engine/contracts.ts';
import { RenderGrants } from '../src/engine/render.ts';
import { Activation, HostIdentity } from '../src/engine/services.ts';
import { ShellConfig, ShellHandler, ShellRoutes, Turnstile } from '../src/shell/host.ts';
import { SHELL } from '../src/shell/nav.ts';
import { manifest } from './engine-fixture.ts';
import { NoDb } from './support/no-db.ts';
import { refused, refused_files } from './support/refused.ts';
import { admin } from './write-fixture.ts';

const URL_OF = 'http://workspace.test';
const ports = Layer.mergeAll(
	audit_from_abi(memory_audit().port),
	Logs.fromAbi({ write: () => {}, query: async () => [] }),
	Files.fromAbi(refused_files),
	Ai.fromAbi({ system1: off, system2: off, embed: off }),
	Keys.fromAbi(keys_port(randomBytes(32))),
	Http.fromAbi(off),
	Turnstile.fromAbi(off),
	Transport.fromAbi({ Mail: { send: refused('email') }, Sms: off, Push: off }),
	GuestIsolates.fromAbi(node_guests({})),
	Drivers.fromAbi(off),
	Images.fromAbi(images_port),
	Convert.fromAbi(off),
	Render.fromAbi(off),
	WebRead.fromAbi(off),
	Browser.fromAbi(off),
	Geo.fromAbi(off),
	Layer.succeed(DeadlinePort, {
		announce: () => Effect.void,
		settle: () => Effect.void,
		teardown: () => Effect.void
	}),
	NoDb,
	Layer.succeed(Activation, {
		scope: 'shell',
		epoch: '',
		release: 'shell',
		public_url: URL_OF,
		guest: Option.none()
	})
).pipe(Layer.provideMerge(Layer.mergeAll(BunFileSystem.layer, BunPath.layer, BunCrypto.layer)));
const identity = Layer.effect(
	HostIdentity,
	Effect.flatMap(TenantDb, (db) =>
		make_identity_host({
			db,
			now: Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms)),
			windows: new RateWindows(),
			keys: { session: Buffer.alloc(32), ipMac: Buffer.alloc(32) },
			public_url: URL_OF
		})
	)
);
const shell = ShellRoutes.pipe(
	Layer.provide(
		Layer.succeed(ShellConfig, {
			public_url: URL_OF,
			workspace: () => ({ name: 'Acme', handle: 'acme' })
		})
	),
	Layer.provide(EngineLive(manifest)),
	Layer.provide(identity),
	Layer.provide(ports)
);

const failure = { code: 'internal', message: 'The request failed.' };

/** The status and body `method path` is answered with. */
const answer = (method: string, path: string) =>
	Effect.gen(function* () {
		const { handle } = yield* ShellHandler;
		const answered = yield* handle(
			HttpServerRequest.fromWeb(new Request(`${URL_OF}${path}`, { method }))
		);
		if (Option.isNone(answered)) return null;
		const response = HttpServerResponse.toWeb(answered.value);
		return { status: response.status, body: yield* Effect.promise(() => response.json()) };
	}).pipe(Effect.provide(shell));

it.effect.each(['//', '///', '//['])(
	'a GET of %s, which is no URL, is answered as a POST of it is',
	(path) =>
		Effect.gen(function* () {
			for (const method of ['POST', 'GET'])
				expect(yield* answer(method, path)).toEqual({ status: 500, body: { error: failure } });
		})
);

it.effect('a boot that fails names its workspace', () =>
	Effect.gen(function* () {
		expect(yield* answer('GET', SHELL)).toEqual({
			status: 500,
			body: {
				error: {
					...failure,
					workspace: expect.objectContaining({ name: 'Acme', handle: 'acme' })
				}
			}
		});
	})
);

it.effect('the host’s part of Studio is for people: no print, agent or kiosk reaches it', () =>
	Effect.gen(function* () {
		let reached = 0;
		const sessions: Readonly<Record<string, Authority>> = {
			nbr_render: { ...admin, render: true },
			nbr_agent: { ...admin, agent: { conversation: 'conv-1' } },
			nbr_kiosk: { ...admin, kiosk: 'front-desk' },
			nbr_member: admin
		};
		const unused = () => Promise.reject(new Error('the test asks for none of this'));
		const studio = ShellRoutes.pipe(
			Layer.provide(
				Layer.succeed(ShellConfig, {
					public_url: URL_OF,
					workspace: () => ({ name: 'Acme', handle: 'acme' }),
					studio: {
						state: unused,
						run: unused,
						file: unused,
						inspect: unused,
						handle: () => {
							reached++;
							return Promise.resolve({ status: 200, body: { ok: true } });
						}
					}
				})
			),
			Layer.provideMerge(
				Layer.merge(
					EngineLive(manifest),
					Layer.succeed(RenderGrants, {
						grant: () => Effect.succeed('nbr_render'),
						of: (token) => sessions[token]
					})
				)
			),
			Layer.provide(identity),
			Layer.provideMerge(ports)
		);
		const ask = (token: string) =>
			Effect.flatMap(ShellHandler, ({ handle }) =>
				handle(
					HttpServerRequest.fromWeb(
						new Request(`${URL_OF}${SHELL}/studio/ext/ping`, {
							headers: { authorization: `Bearer ${token}` }
						})
					)
				)
			).pipe(
				Effect.map(Option.getOrThrow),
				Effect.map(({ status }) => status)
			);
		yield* Effect.gen(function* () {
			for (const token of ['nbr_render', 'nbr_agent', 'nbr_kiosk'])
				expect(yield* ask(token), token).toBe(403);
			expect(reached).toBe(0);
			expect(yield* ask('nbr_member')).toBe(200);
			expect(reached).toBe(1);
		}).pipe(Effect.provide(studio));
	})
);
