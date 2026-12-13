import type { AppConfig } from './config.ts';

/** The native Capacitor plugin keeps its own field names; authored config is adapted below. */
type ShellPluginConfig = {
	readonly host: string;
	readonly allowNavigation: ReadonlyArray<string>;
	readonly teamId?: string;
	readonly apsEnvironment?: 'development' | 'production';
} & ({ readonly pinned: true; readonly workspace: string } | { readonly pinned: false });

/** The subset of Capacitor's `CapacitorConfig` this shell writes as `capacitor.config.json`. */
type CapacitorConfig = {
	readonly appId: string;
	readonly appName: string;
	readonly webDir: string;
	readonly backgroundColor?: string;
	readonly appendUserAgent: string;
	readonly android: {
		readonly path: string;
		readonly useLegacyBridge: false;
		readonly includePlugins: ReadonlyArray<string>;
	};
	readonly ios: { readonly path: string };
	readonly server: {
		readonly url: string;
		readonly appStartPath?: string;
		readonly allowNavigation: ReadonlyArray<string>;
		readonly errorPath: string;
		readonly cleartext?: true;
	};
	readonly plugins: {
		readonly Keyboard: { readonly resize: 'native' };
		readonly NorbitalShell: ShellPluginConfig;
	};
};

const USER_AGENT = 'NorbitalApp/1';
const OFFLINE_PAGE = 'offline.html';

/** True when the host is a development server reached over plain HTTP. */
export const cleartext = (config: AppConfig) => new URL(config.host).protocol === 'http:';

/** The address the app opens: the pinned workspace page, or the host. */
const start = (config: AppConfig) => new URL(config.start ?? config.workspace ?? config.host);

/** True when the WebView also trusts the host's subdomains: an unpinned app on a named host (an IP has none). */
const subdomains = (config: AppConfig) =>
	config.workspace === undefined && !/^[\d.]+$|^\[/.test(new URL(config.host).hostname);

const shellPluginConfig = (config: AppConfig): ShellPluginConfig =>
	config.workspace === undefined
		? {
				host: config.host,
				pinned: false,
				allowNavigation: config.allow_navigation ?? [],
				teamId: config.ios.team_id,
				apsEnvironment: config.ios.aps_environment
			}
		: {
				host: config.host,
				workspace: config.workspace,
				pinned: true,
				allowNavigation: config.allow_navigation ?? [],
				teamId: config.ios.team_id,
				apsEnvironment: config.ios.aps_environment
			};

/**
 * The Capacitor configuration for an app. The native projects live beside it in `ios/` and `android/`, the
 * offline fallback in `www/`. Capacitor routes by host mask (`*.` matches one label); an origin on a non-default port
 * or plain HTTP also needs its explicit origin rule for Android's bridge. An unpinned app adds the host's subdomains.
 */
export const capacitorConfig = (config: AppConfig): CapacitorConfig => {
	const origin = new URL(config.workspace ?? config.host);
	const port = origin.port === '' ? '' : `:${origin.port}`;
	const wildcard = subdomains(config);
	const background = config.splash?.color ?? config.theme_color;
	return {
		appId: config.id,
		appName: config.name,
		webDir: 'www',
		...(background === undefined ? {} : { backgroundColor: background }),
		appendUserAgent: USER_AGENT,
		// Android uses the system LocationManager. Keep the community tracker on iOS only.
		android: {
			path: 'android',
			useLegacyBridge: false,
			includePlugins: [
				'@capacitor/app',
				'@capacitor/browser',
				'@capacitor/keyboard',
				'@capacitor/local-notifications'
			]
		},
		ios: { path: 'ios' },
		server: {
			url: config.start ?? config.workspace ?? config.host,
			allowNavigation: [
				origin.hostname,
				...(wildcard ? [`*.${origin.hostname}`] : []),
				...(origin.protocol === 'https:' && origin.port === ''
					? []
					: [
							origin.origin,
							...(wildcard ? [`${origin.protocol}//*.${origin.hostname}${port}`] : [])
						]),
				...(config.allow_navigation ?? [])
			],
			errorPath: OFFLINE_PAGE,
			...(cleartext(config) ? { cleartext: true } : {})
		},
		plugins: {
			Keyboard: { resize: 'native' },
			NorbitalShell: shellPluginConfig(config)
		}
	};
};

/**
 * Android's copy: Capacitor Android also registers `server.url` as a WebView origin rule, which may not carry a path —
 * a refused rule silently drops its native bridge — so Android loads the origin and starts at the path. iOS keeps the
 * full address: Capacitor iOS reads `appStartPath` as a bundled file.
 */
export const androidCapacitorConfig = (config: AppConfig): CapacitorConfig => {
	const base = capacitorConfig(config);
	const origin = start(config);
	return {
		...base,
		plugins: {
			...base.plugins,
			NorbitalShell: {
				host: config.host,
				allowNavigation: config.allow_navigation ?? [],
				...(config.workspace === undefined
					? { pinned: false as const }
					: { pinned: true as const, workspace: config.workspace })
			}
		},
		server: {
			...base.server,
			url: origin.origin,
			...(origin.pathname === '/' ? {} : { appStartPath: origin.pathname })
		}
	};
};
