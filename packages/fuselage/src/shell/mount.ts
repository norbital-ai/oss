// Mounting the workspace shell in the browser. The build hands it the app and group literals (routes are
// resolved client-side), one lazy chunk per page (`'<app>/<page>'`), and the components other areas own: the agent's
// conversation, each model's representation, each integration definition's setup and each custom field's renderer.
import { mount, unmount, type Component } from 'svelte';
import type { CustomFieldEntry, RepresentationLoader } from '@norbital-ai/ui';
import type { FuselageConfig } from '../page/fuselage.ts';
import type { IntegrationUi } from './integration/setup.ts';
import { await_device, resolve_device, type DeviceApi } from '../page/device.ts';
import { chosenLocale, load_framework_zh } from './i18n.ts';
import type { ShellManifest } from './nav.ts';
import { unguarded } from './release-adoption.ts';
import type { AgentRequest, ShellFuselage, ShellPageContext } from './runtime.ts';
import Shell from './Shell.svelte';
import { Effect, Layer, ManagedRuntime, Result, Schema } from 'effect';
import { mount_edge } from '@norbital-ai/ui/effect';

const InitialModules = Schema.Struct({
	css: Schema.Array(Schema.String),
	native_modules: Schema.Array(Schema.String)
});
export const INITIAL_MODULES_ID = 'fuselage-initial-modules';

/** The browser waits for shell styles; the native app also warms the workspace's main-thread modules. */
export const initialize_shell_assets = (entry: string): Promise<void> =>
	Effect.runPromise(
		Effect.gen(function* () {
			const text = document.getElementById(INITIAL_MODULES_ID)?.textContent;
			if (text === undefined || text === null)
				return yield* Effect.fail(new Error('Initial workspace module list is missing.'));
			const assets = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(InitialModules))(text);
			const base = new URL('../', entry);
			const resolve = (path: string) => {
				const url = new URL(path, base);
				if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname))
					throw new Error('Initial workspace asset is outside this release.');
				return url.href;
			};
			yield* Effect.all(
				[
					Effect.gen(function* () {
						yield* Effect.tryPromise(await_device);
						const { platform } = resolve_device();
						if (platform !== 'ios' && platform !== 'android') return;
						yield* Effect.forEach(
							assets.native_modules,
							(path) =>
								Effect.tryPromise(async () => {
									await import(/* @vite-ignore */ resolve(path));
								}),
							{ concurrency: 'unbounded', discard: true }
						);
					}),
					Effect.forEach(
						assets.css,
						(path) =>
							Effect.gen(function* () {
								const href = yield* Effect.try(() => resolve(path));
								const existing = [
									...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')
								].find((link) => link.href === href);
								if (existing !== undefined && existing.sheet !== null) return;
								yield* Effect.callback<void, Error>((resume) => {
									const link = existing ?? document.createElement('link');
									const loaded = () => resume(Effect.void);
									const failed = () =>
										resume(Effect.fail(new Error(`Workspace stylesheet failed to load: ${href}`)));
									link.addEventListener('load', loaded, { once: true });
									link.addEventListener('error', failed, { once: true });
									if (existing === undefined) {
										link.rel = 'stylesheet';
										link.href = href;
										document.head.append(link);
									} else if (existing.sheet !== null) {
										loaded();
									}
									return Effect.sync(() => {
										link.removeEventListener('load', loaded);
										link.removeEventListener('error', failed);
									});
								});
							}),
						{ concurrency: 'unbounded', discard: true }
					)
				],
				{ concurrency: 'unbounded', discard: true }
			);
		})
	);

type LocaleTexts = { readonly [locale: string]: { readonly [key: string]: string } };
type LocaleLoaders = Readonly<
	Record<string, () => Promise<{ readonly default: { readonly [key: string]: string } }>>
>;

/** Browser shell configuration, including optional Device supplied by its host. */
export type ShellMountConfig = {
	manifest: ShellManifest;
	/** The artifact's display name, available before the caller's boot response arrives. */
	workspace_name?: string;
	/** Shell styles and, in the native app, device and module readiness before mounting. */
	ready?: Promise<void>;
	/** Server-rendered routes use a document navigation to admit and load the new public page. */
	public_routes?: readonly string[];
	/** `'<app>/<page>'` (apps) and `'kiosk/<kiosk>/<page>'` (kiosks) → the page chunk. */
	pages: {
		readonly [page: string]: () => Promise<{ default: Component<{ ctx: ShellPageContext }> }>;
	};
	/** App session components stay mounted across navigation for signed-in callers with access to that app. */
	sessions?: { readonly [app: string]: Component<{ ctx: ShellPageContext }> };
	messages?: { readonly [key: string]: string };
	/** Each locale's `+<locale>.messages.ts`, selected by the viewer's choice over `messages`. */
	locales?: LocaleTexts;
	/** Loads the texts of a locale the viewer picks later (`load_active_locale`). */
	locale_loaders?: LocaleLoaders;
	agent?: Component<{ fuselage: ShellFuselage; request: AgentRequest; on_close: () => void }>;
	/** Each model's `+representation.svelte`, loaded on first use; every `RecordShell` (sheet or page) reads it. */
	representations?: { readonly [model: string]: RepresentationLoader };
	/** What each integration draws of its own (`IntegrationUi`), by definition, each part loaded when it first shows. */
	integration_uis?: { readonly [integration: string]: IntegrationUi };
	/** The workspace's custom fields: their shape, and the `+renderer.svelte` that shows and edits them. */
	custom_fields?: { readonly [field: string]: CustomFieldEntry };
	fetch?: typeof fetch;
	/** Optional Device from the embedding host; otherwise the native shell's injected Device or the browser's are used. */
	device?: DeviceApi;
	/** The live stream's source; default the browser's `EventSource` (tests and `sweep()` give their own). */
	open_stream?: FuselageConfig['open_stream'];
};

/** Resolves only the active viewer locale catalog so unused locale chunks never enter the initial JS download. */
export async function load_active_locale(
	workspaceLocale: string,
	loaders: LocaleLoaders
): Promise<LocaleTexts> {
	const printing =
		typeof location !== 'undefined' && new URL(location.href).searchParams.has('print');
	const available = [workspaceLocale, ...Object.keys(loaders)];
	const tag = (printing ? workspaceLocale : chosenLocale(workspaceLocale, available)).toLowerCase();
	const primary = tag.split('-')[0] ?? tag;
	// the framework's own Chinese copy is a chunk of its own, fetched before a Chinese page first renders
	if (primary === 'zh') await load_framework_zh();
	const chosenKey =
		loaders[tag] !== undefined ? tag : loaders[primary] !== undefined ? primary : undefined;
	const loader = chosenKey === undefined ? undefined : loaders[chosenKey];
	if (chosenKey === undefined || loader === undefined) return {};
	const mod = await loader();
	return { [chosenKey]: mod.default };
}

/** Mounts the workspace browser shell with optional Device supplied by its embedding host. */
export function mount_shell(target: HTMLElement, config: ShellMountConfig): () => Promise<void> {
	let ended = false;
	// the words are read once, where they appear: a chosen language is shown by drawing the shell again with its texts
	const redraw = Effect.gen(function* () {
		const locales = yield* Effect.tryPromise(() =>
			load_active_locale(config.manifest.workspace.locale, config.locale_loaders ?? {})
		);
		// a page that would hold a reload is asked by one, in the browser's own words
		if (!(yield* unguarded)) return location.reload();
		const closing = close;
		void closing().finally(() => {
			// a second choice may have waited for the same end: one shell is drawn
			if (close === closing && !ended) close = show(target, { ...config, locales }, redraw);
		});
	}).pipe(
		Effect.catch((error) =>
			Effect.logWarning('The language’s texts did not load; the page reloads', error).pipe(
				Effect.andThen(Effect.sync(() => location.reload()))
			)
		)
	);
	let close = show(target, config, redraw);
	return () => {
		ended = true;
		return close();
	};
}
/** One drawing of the shell; closing it twice waits for the same end. */
function show(
	target: HTMLElement,
	config: ShellMountConfig,
	redraw: Effect.Effect<void>
): () => Promise<void> {
	const dispose = mount_edge(ManagedRuntime.make(Layer.empty));
	const view = mount(Shell, { target, props: { config, redraw } });
	let closed: Promise<void> | undefined;
	return () => {
		if (closed !== undefined) return closed;
		const started = Result.try(() => unmount(view));
		const finished = Result.isFailure(started)
			? Promise.resolve(Result.fail(started.failure))
			: started.success.then(Result.succeed, (error: unknown) => Result.fail(error));
		return (closed = finished.then(async (unmounted) => {
			await dispose();
			Result.getOrThrow(unmounted);
		}));
	};
}
