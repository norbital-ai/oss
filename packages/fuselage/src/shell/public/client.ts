import { Effect, Exit, Layer, ManagedRuntime, Queue, Scope } from 'effect';
import { hydrate, mount, tick, unmount, type Component } from 'svelte';
import { mount_edge } from '@norbital-ai/ui/effect';
import { create_fuselage, type Fuselage, type FuselageConfig } from '../../page/fuselage.ts';
import { attachPolicyNarrowing } from '../../page/policy-narrowing.ts';
import { await_device } from '../../page/device.ts';
import { public_context, public_ui } from './context.ts';
import { view_client } from '../../page/view-client.ts';
import type { UiContext } from '@norbital-ai/ui';
import {
	decodePublicHydration,
	PublicHydrationFailure,
	PUBLIC_HYDRATION_ID,
	public_read_key,
	type PublicBoot
} from '../../protocol/public-page.ts';
import Turnstile from '../auth/Turnstile.svelte';
import type { ChallengeQueue } from '../runtime.ts';
import { HEADERS, PATHS } from '../../protocol/wire.ts';

export type PublicClient = ReturnType<
	typeof attachPolicyNarrowing<
		Omit<Fuselage, 'native_query' | 'native_act' | 'observe' | 'closed' | 'sync'> &
			ReturnType<typeof public_context>
	>
> &
	UiContext;

const scopedFetch =
	(
		boot: PublicBoot,
		challenge: ChallengeQueue | null,
		fetch: typeof globalThis.fetch
	): typeof globalThis.fetch =>
	(input, init) => {
		const request = new Request(
			typeof input === 'string' ? new URL(input, location.href) : input,
			init
		);
		const url = new URL(request.url);
		const path = url.pathname.slice(boot.base.length);
		if (url.origin !== location.origin || !path.startsWith('/__fuselage/')) return fetch(request);
		const headers = new Headers(request.headers);
		if (boot.visitor !== null && boot.kiosk === null) headers.set('Fuselage-App', boot.visitor.app);
		if (boot.kiosk !== null) headers.set(HEADERS.kiosk, boot.kiosk);
		const challenged =
			challenge !== null &&
			((request.method === 'POST' && (path === PATHS.act || path === PATHS.session.code)) ||
				(request.method === 'PUT' && path.startsWith(PATHS.files)));
		return (
			challenged
				? Effect.runPromise(challenge.take, { signal: request.signal })
				: Promise.resolve(null)
		).then((token) => {
			if (token !== null) headers.set(HEADERS.challenge, token);
			return fetch(new Request(request, { headers }));
		});
	};

/** Hydrates the same wrapper and decoded props the isolated server rendered; navigation stays document based. */
export const hydrate_public_page = (
	component: Component<{ boot: PublicBoot; ctx: PublicClient }>,
	route: string,
	options: {
		readonly fetch?: typeof globalThis.fetch;
		readonly open_stream?: FuselageConfig['open_stream'];
	} = {}
) =>
	Effect.gen(function* () {
		const target = document.getElementById('fuselage');
		const text = document.getElementById(PUBLIC_HYDRATION_ID)?.textContent;
		const release = document
			.querySelector('meta[name="fuselage-release"]')
			?.getAttribute('content');
		if (
			target === null ||
			text === undefined ||
			text === null ||
			release === undefined ||
			release === null
		)
			return yield* new PublicHydrationFailure({
				reason: 'Public page hydration metadata is missing.'
			});
		const props = yield* decodePublicHydration(text, { route, release });
		let initialReads = props.reads;
		yield* Effect.tryPromise(await_device);
		const scope = yield* Scope.make();
		const tokens = yield* Queue.unbounded<string>();
		let reset = () => {};
		const challenge: ChallengeQueue | null =
			props.boot.visitor?.site_key === undefined
				? null
				: {
						put: (token) => {
							Queue.offerUnsafe(tokens, token);
						},
						take: Queue.take(tokens).pipe(Effect.tap(() => Effect.sync(() => reset()))),
						setReset: (next) => {
							reset = next;
						}
					};
		const pageClient = yield* create_fuselage({
			actor: props.boot.actor,
			policies: props.boot.policies,
			locale: props.boot.workspace.locale,
			tz: props.boot.workspace.tz,
			messages: props.boot.messages,
			base: props.boot.base,
			catalog: props.boot.catalog,
			read_catalog: props.boot.read_catalog,
			operation_outputs: props.boot.operation_outputs,
			describe: props.boot.describe,
			contract: props.boot.contract,
			initial_read: (read) => initialReads[public_read_key(read)],
			fetch: scopedFetch(props.boot, challenge, options.fetch ?? globalThis.fetch),
			open_stream: (url) => {
				const scoped = new URL(url, location.href);
				if (props.boot.visitor !== null && props.boot.kiosk === null)
					scoped.searchParams.set('app', props.boot.visitor.app);
				if (props.boot.kiosk !== null) scoped.searchParams.set('kiosk', props.boot.kiosk);
				return (
					options.open_stream?.(scoped.href) ?? new EventSource(scoped, { withCredentials: true })
				);
			}
		}).pipe(
			Scope.provide(scope),
			Effect.onError(() => Scope.close(scope, Exit.void))
		);
		const {
			native_query: _native_query,
			native_act: _native_act,
			observe: _observe,
			closed: _closed,
			sync: _sync,
			...authored
		} = pageClient;
		const page = attachPolicyNarrowing(Object.assign(authored, public_context(props.boot)), {
			policies: props.boot.policies,
			effectiveAdmin: false,
			catalog: props.boot.catalog,
			readCatalog: props.boot.read_catalog,
			automations: props.boot.automations
		});
		const views = view_client(
			{ ...pageClient, ...public_context(props.boot) },
			props.boot.read_catalog,
			props.boot.catalog
		);
		const ctx = Object.assign(page, { ui: public_ui(props.boot, page, views) });
		const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
		const view = yield* Effect.try({
			try: () => hydrate(component, { target, props: { boot: props.boot, ctx }, recover: false }),
			catch: (cause) => new PublicHydrationFailure({ reason: String(cause) })
		}).pipe(
			Effect.onError(() =>
				Scope.close(scope, Exit.void).pipe(Effect.ensuring(Effect.promise(dispose)))
			)
		);
		const mountWidget = (target: HTMLElement, site_key: string, queue: ChallengeQueue) =>
			mount(Turnstile, { target, props: { site_key, queue } });
		let widget: ReturnType<typeof mountWidget> | null = null;
		let closed = false;
		const cleanup = Effect.suspend(() => {
			if (closed) return Effect.void;
			closed = true;
			const mountedWidget = widget;
			return Effect.tryPromise(() => unmount(view)).pipe(
				Effect.ensuring(
					mountedWidget === null
						? Effect.void
						: Effect.tryPromise(() => unmount(mountedWidget)).pipe(Effect.orDie)
				),
				Effect.ensuring(
					Scope.close(scope, Exit.void).pipe(Effect.ensuring(Effect.promise(dispose)))
				)
			);
		});
		yield* Effect.promise(tick).pipe(Effect.onError(() => cleanup.pipe(Effect.orDie)));
		initialReads = {};
		const challengeTarget = document.getElementById('fuselage-public-challenge');
		if (
			challenge !== null &&
			challengeTarget !== null &&
			props.boot.visitor?.site_key !== undefined
		) {
			const site_key = props.boot.visitor.site_key;
			widget = yield* Effect.try({
				try: () => mountWidget(challengeTarget, site_key, challenge),
				catch: (cause) => new PublicHydrationFailure({ reason: String(cause) })
			}).pipe(Effect.onError(() => cleanup.pipe(Effect.orDie)));
		}
		const close = (event: PageTransitionEvent) => {
			if (event.persisted) return;
			window.removeEventListener('pagehide', close);
			void Effect.runPromise(
				cleanup.pipe(
					Effect.catchCause((cause) =>
						Effect.sync(() => console.error('Public page cleanup failed', cause))
					)
				)
			);
		};
		window.addEventListener('pagehide', close);
		return () => {
			window.removeEventListener('pagehide', close);
			return Effect.runPromise(cleanup);
		};
	});
