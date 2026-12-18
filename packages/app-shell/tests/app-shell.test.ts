import { test } from '@effect/vitest';
import { deepStrictEqual, ok, strictEqual } from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Result, Schema } from 'effect';
import { androidCapacitorConfig, capacitorConfig } from '../src/capacitor.ts';
import { AppConfig, define_app, onHost } from '../src/config.ts';
import {
	NATIVE_PACKAGES,
	nativeManifest,
	renderTemplate,
	runtimeScript,
	templateValues
} from '../src/generate.ts';
import { exportOptions } from '../src/release.ts';

const decode = Schema.decodeUnknownResult(AppConfig, { onExcessProperty: 'error' });
const sample = define_app({
	id: 'com.mericlean.cleaner',
	name: "Mericlean Cleaner's App",
	description: 'Jobs for cleaners.',
	version: '1.2.3',
	build: 7,
	icon: './icon.png',
	splash: { color: '#0a7cff' },
	host: 'https://apps.example.test',
	workspace: 'https://apps.example.test/mericlean/apps/cleaner',
	allow_navigation: ['*.stripe.com'],
	capabilities: {
		location: { background: true, purpose: 'Share your route while on a job.' },
		notifications: true,
		camera: { purpose: 'Photograph completed work.' },
		microphone: { purpose: 'Record a voice note.' }
	},
	ios: { team_id: 'ABCDE12345', aps_environment: 'production' },
	android: {}
});
const app = (overrides: Partial<typeof sample> = {}) => {
	const decoded = decode({ ...sample, ...overrides });
	if (Result.isFailure(decoded)) throw new Error(decoded.failure.message);
	return decoded.success;
};
const refused = (overrides: Partial<typeof sample>) =>
	strictEqual(Result.isFailure(decode({ ...sample, ...overrides })), true);
const unpinned = (overrides: Partial<typeof sample> = {}) => {
	const { workspace: _, ...rest } = { ...sample, ...overrides };
	const decoded = decode(rest);
	if (Result.isFailure(decoded)) throw new Error(decoded.failure.message);
	return decoded.success;
};
const local = { host: 'http://localhost:5173', workspace: 'http://t-abc.localhost:5173/acme' };

test('config admits https workspaces and the development hosts over http only', () => {
	strictEqual(app().workspace, sample.workspace);
	strictEqual(
		app({ host: 'http://localhost:5173', workspace: 'http://localhost:5173/acme' }).workspace,
		'http://localhost:5173/acme'
	);
	strictEqual(
		app({ host: 'http://10.0.2.2:5173', workspace: 'http://10.0.2.2:5173/acme' }).workspace,
		'http://10.0.2.2:5173/acme'
	);
	strictEqual(app(local).workspace, local.workspace);
	refused({ host: 'http://localhost.example', workspace: 'http://localhost.example/acme' });
	refused({ host: 'http://acme.example', workspace: 'http://acme.example/acme' });
	refused({ workspace: 'https://user:secret@apps.example.test/acme' });
	refused({ workspace: 'https://apps.example.test/acme?x=1' });
	refused({ workspace: 'apps.example.test' });
});

test('config requires a host origin; the workspace is optional and must be on the host', () => {
	strictEqual(unpinned().workspace, undefined);
	strictEqual(
		app({ host: 'https://example.test', workspace: 'https://t-abc.workspaces.example.test/apps/x' })
			.host,
		'https://example.test'
	);
	const { host: _, ...hostless } = sample;
	strictEqual(Result.isFailure(decode(hostless)), true);
	refused({ host: 'https://apps.example.test/' });
	refused({ host: 'https://apps.example.test/mericlean' });
	refused({ host: 'http://apps.example.test' });
	refused({ workspace: 'https://other.example/acme' });
	refused({ workspace: 'https://evilapps.example.test/acme' });
	refused({ workspace: 'https://apps.example.test:8443/acme' });
});

test('the host trusts its origin and its subdomains on the same scheme and port only', () => {
	const host = new URL('https://example.test');
	const trusts = (url: string) => onHost(host, new URL(url));
	strictEqual(trusts('https://example.test/x'), true);
	strictEqual(trusts('https://t-abc.workspaces.example.test/x'), true);
	strictEqual(trusts('https://evilexample.test/x'), false);
	strictEqual(trusts('https://example.test.example/x'), false);
	strictEqual(trusts('http://t-abc.example.test/x'), false);
	strictEqual(trusts('https://t-abc.example.test:8443/x'), false);
});

test('an unpinned app opens its configured start path while admitting separate workspace origins', () => {
	const config = {
		...unpinned({ host: 'https://example.test' }),
		start: 'https://launch.example.test/choose/site'
	};
	strictEqual(Result.isSuccess(decode(config)), true);
	strictEqual(capacitorConfig(config).server?.url, config.start);
	ok(capacitorConfig(config).server?.allowNavigation?.includes('*.example.test'));
	strictEqual(androidCapacitorConfig(config).server?.url, 'https://launch.example.test');
	strictEqual(androidCapacitorConfig(config).server?.appStartPath, '/choose/site');
	strictEqual(capacitorConfig(config).plugins?.NorbitalShell?.pinned, false);
	strictEqual(Result.isFailure(decode({ ...config, start: 'https://untrusted.test/' })), true);
	strictEqual(
		Result.isFailure(decode({ ...config, workspace: 'https://acme.example.test/' })),
		true
	);
});

test('config refuses malformed identities, versions and hosts', () => {
	refused({ id: 'cleaner' });
	refused({ id: 'com.mericlean.cleaner-app' });
	refused({ version: '1.2' });
	refused({ build: 0 });
	refused({ allow_navigation: ['https://stripe.com'] });
	refused({ ios: { team_id: 'short', aps_environment: 'production' } });
});

test('capacitor config loads the workspace and keeps navigation on its host and the allowed hosts', () => {
	deepStrictEqual(capacitorConfig(app()), {
		appId: 'com.mericlean.cleaner',
		appName: "Mericlean Cleaner's App",
		webDir: 'www',
		backgroundColor: '#0a7cff',
		appendUserAgent: 'NorbitalApp/1',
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
			url: 'https://apps.example.test/mericlean/apps/cleaner',
			allowNavigation: ['apps.example.test', '*.stripe.com'],
			errorPath: 'offline.html'
		},
		plugins: {
			Keyboard: { resize: 'native' },
			NorbitalShell: {
				host: 'https://apps.example.test',
				workspace: 'https://apps.example.test/mericlean/apps/cleaner',
				pinned: true,
				allowNavigation: ['*.stripe.com'],
				teamId: 'ABCDE12345',
				apsEnvironment: 'production'
			}
		}
	});
	const development = capacitorConfig(app(local));
	deepStrictEqual(development.server.allowNavigation, [
		't-abc.localhost',
		'http://t-abc.localhost:5173',
		'*.stripe.com'
	]);
	strictEqual(development.server.cleartext, true);
	strictEqual(
		capacitorConfig(app({ workspace: 'https://apps.example.test' })).server.appStartPath,
		undefined
	);
	deepStrictEqual(androidCapacitorConfig(app(local)).server.url, 'http://t-abc.localhost:5173');
	deepStrictEqual(androidCapacitorConfig(app(local)).server.appStartPath, '/acme');
});

test('an unpinned app starts at the host and stays on its subdomains', () => {
	const config = capacitorConfig(unpinned());
	strictEqual(config.server.url, 'https://apps.example.test');
	deepStrictEqual(config.server.allowNavigation, [
		'apps.example.test',
		'*.apps.example.test',
		'*.stripe.com'
	]);
	deepStrictEqual(config.plugins.NorbitalShell, {
		host: 'https://apps.example.test',
		pinned: false,
		allowNavigation: ['*.stripe.com'],
		teamId: 'ABCDE12345',
		apsEnvironment: 'production'
	});
	const development = androidCapacitorConfig(unpinned({ host: local.host }));
	strictEqual(development.server.url, 'http://localhost:5173');
	strictEqual(development.server.appStartPath, undefined);
	deepStrictEqual(development.server.allowNavigation, [
		'localhost',
		'*.localhost',
		'http://localhost:5173',
		'http://*.localhost:5173',
		'*.stripe.com'
	]);
	deepStrictEqual(
		capacitorConfig(unpinned({ host: 'http://10.0.2.2:5173' })).server.allowNavigation,
		['10.0.2.2', 'http://10.0.2.2:5173', '*.stripe.com']
	);
});

const templates = fileURLToPath(new URL('../templates', import.meta.url));
const files = (dir: string): Array<string> =>
	readdirSync(dir).flatMap((name) => {
		const file = join(dir, name);
		return statSync(file).isDirectory() ? files(file) : [file];
	});

test('every template placeholder renders and capabilities shape the native declarations', () => {
	const values = templateValues(app());
	for (const file of files(templates).filter((file) => !['.jar', '.png'].includes(extname(file))))
		ok(!/\{\{[A-Z_]+\}\}/.test(renderTemplate(readFileSync(file, 'utf8'), values)), file);
	strictEqual(values.APP_NAME, 'Mericlean Cleaner&apos;s App');
	strictEqual(values.APP_NAME_ANDROID, "Mericlean Cleaner\\'s App");
	ok(values.IOS_INFO?.includes('<string>location</string>'));
	ok(values.IOS_INFO?.includes('NSCameraUsageDescription'));
	ok(values.IOS_INFO?.includes('NSMicrophoneUsageDescription'));
	ok(values.IOS_INFO?.includes('Record a voice note.'));
	ok(values.ANDROID_PERMISSIONS?.includes('RECORD_AUDIO'));
	ok(values.ANDROID_PERMISSIONS?.includes('MODIFY_AUDIO_SETTINGS'));
	ok(values.IOS_ENTITLEMENTS?.includes('<string>production</string>'));
	ok(values.ANDROID_PERMISSIONS?.includes('ACCESS_BACKGROUND_LOCATION'));
	strictEqual(values.ANDROID_PERMISSIONS?.match(/POST_NOTIFICATIONS/g)?.length, 1);
	ok(values.ANDROID_COMPONENTS?.includes('.NoticesService'));
	ok(values.ANDROID_COMPONENTS?.includes('.LocationSharingService'));
	ok(
		!androidCapacitorConfig(app()).android.includePlugins.includes(
			'@capacitor-community/background-geolocation'
		)
	);
	strictEqual(androidCapacitorConfig(app()).plugins.NorbitalShell.teamId, undefined);
	ok(
		!templateValues(app({ capabilities: { notifications: true } })).ANDROID_COMPONENTS?.includes(
			'LocationSharingService'
		)
	);

	const bare = templateValues(app({ capabilities: {} }));
	strictEqual(bare.IOS_INFO, '');
	strictEqual(bare.IOS_ENTITLEMENTS, '');
	strictEqual(bare.ANDROID_PERMISSIONS, '');
	strictEqual(bare.ANDROID_COMPONENTS, '');
	strictEqual(bare.ANDROID_DEBUG_TRUST, '');
	ok(
		templateValues(app({ android: { debug_ca: './ca.pem' } })).ANDROID_DEBUG_TRUST?.includes(
			'<certificates src="@raw/norbital_debug_ca" />'
		)
	);
	ok(templateValues(app(local)).IOS_INFO?.includes('NSAllowsLocalNetworking'));
});

test('the runtime script scopes the app settings to the bundle', () => {
	const script = runtimeScript(app(), 'void NORBITAL_SHELL;');
	ok(
		script.startsWith(
			'(function () {\nconst NORBITAL_SHELL = {"host":"https://apps.example.test","workspace":"https://apps.example.test/mericlean/apps/cleaner"'
		)
	);
	ok(script.includes('"location":{"background":true},"notifications":true}'));
	ok(script.trimEnd().endsWith('})();'));
});

test('the Capacitor set matches the versions the runtime bundle is built with', () => {
	const manifest: unknown = JSON.parse(
		readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
	);
	const { devDependencies } = Schema.decodeUnknownSync(
		Schema.Struct({ devDependencies: Schema.Record(Schema.String, Schema.String) })
	)(manifest);
	for (const [name, version] of Object.entries(NATIVE_PACKAGES))
		if (name in devDependencies) strictEqual(devDependencies[name], version, name);
	ok(!('@capacitor/cli' in nativeManifest(app()).dependencies));
});

test('export options select App Store Connect and the requested destination', () => {
	ok(exportOptions(app(), 'upload').includes('<string>upload</string>'));
	ok(exportOptions(app(), 'export').includes('<string>ABCDE12345</string>'));
});

const xmlStrings = (xml: string) =>
	new Map(
		[...xml.matchAll(/<string name="([^"]+)">([^<]*)<\/string>/g)].flatMap((match) =>
			match[1] !== undefined && match[2] !== undefined ? [[match[1], match[2]] as const] : []
		)
	);

const iosStrings = (text: string) =>
	new Map(
		[...text.matchAll(/^"([^"]+)"\s*=\s*"([^"]*)";$/gm)].flatMap((match) =>
			match[1] !== undefined && match[2] !== undefined ? [[match[1], match[2]] as const] : []
		)
	);

const decodeXml = (value: string) =>
	value
		.replaceAll('&apos;', "'")
		.replaceAll('&quot;', '"')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&amp;', '&');

test('native and web templates ship complete Chinese localizations', () => {
	const androidEn = xmlStrings(
		readFileSync(join(templates, 'android/app/src/main/res/values/strings.xml'), 'utf8')
	);
	const androidZh = xmlStrings(
		readFileSync(join(templates, 'android/app/src/main/res/values-zh/strings.xml'), 'utf8')
	);
	const identityKeys = new Set([
		'app_name',
		'title_activity_main',
		'package_name',
		'custom_url_scheme'
	]);
	const expectedAndroidZhKeys = [...androidEn.keys()].filter((key) => !identityKeys.has(key));
	deepStrictEqual([...androidZh.keys()].sort(), expectedAndroidZhKeys.sort());
	ok(androidZh.get('location_status')?.includes('点击返回'));
	ok(!androidZh.get('location_status')?.includes('点按'));

	const javaDir = join(templates, 'android/app/src/main/java/ai/norbital/shell');
	for (const file of files(javaDir).filter((f) => f.endsWith('.java'))) {
		const source = readFileSync(file, 'utf8');
		for (const match of source.matchAll(/(?<!android\.)R\.string\.([a-z0-9_]+)/g)) {
			const key = match[1];
			if (key === undefined) continue;
			ok(androidEn.has(key), `${file} references missing English Android string ${key}`);
			if (!identityKeys.has(key))
				ok(androidZh.has(key), `${file} references missing Chinese Android string ${key}`);
		}
	}

	const values = templateValues(app());
	const plist = renderTemplate(
		readFileSync(join(templates, 'ios/App/App/Info.plist'), 'utf8'),
		values
	);
	ok(plist.includes('<key>CFBundleLocalizations</key>'));
	ok(plist.includes('<string>en</string>'));
	ok(plist.includes('<string>zh-Hans</string>'));

	const pbxproj = readFileSync(join(templates, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8');
	ok(pbxproj.includes('"zh-Hans"'));
	ok(pbxproj.includes('Localizable.strings in Resources'));

	const iosEn = iosStrings(
		readFileSync(join(templates, 'ios/App/App/en.lproj/Localizable.strings'), 'utf8')
	);
	const iosZh = iosStrings(
		readFileSync(join(templates, 'ios/App/App/zh-Hans.lproj/Localizable.strings'), 'utf8')
	);
	deepStrictEqual([...iosZh.keys()].sort(), [...iosEn.keys()].sort());
	const swift = readFileSync(join(templates, 'ios/App/App/NorbitalShell.swift'), 'utf8');
	for (const match of swift.matchAll(/NSLocalizedString\("([^"]+)"/g)) {
		const key = match[1];
		if (key === undefined) continue;
		ok(iosEn.has(key), `NorbitalShell.swift references missing English iOS string ${key}`);
		ok(iosZh.has(key), `NorbitalShell.swift references missing Chinese iOS string ${key}`);
	}

	const indexHtml = renderTemplate(readFileSync(join(templates, 'www/index.html'), 'utf8'), values);
	const indexScript = indexHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
	ok(indexScript !== undefined);
	const indexTitle = decodeXml(indexHtml.match(/<title>([^<]*)<\/title>/)?.[1] ?? '');
	const indexDoc = {
		documentElement: { lang: 'en' },
		title: indexTitle,
		body: { textContent: `Connecting to ${indexTitle}…` }
	};
	runInNewContext(indexScript, { document: indexDoc, navigator: { language: 'en-US' } });
	strictEqual(indexDoc.documentElement.lang, 'en');
	strictEqual(indexDoc.body.textContent, "Connecting to Mericlean Cleaner's App…");
	runInNewContext(indexScript, { document: indexDoc, navigator: { language: 'zh-CN' } });
	strictEqual(indexDoc.documentElement.lang, 'zh');
	strictEqual(indexDoc.body.textContent, "正在连接 Mericlean Cleaner's App…");

	const offlineHtml = renderTemplate(
		readFileSync(join(templates, 'www/offline.html'), 'utf8'),
		values
	);
	const offlineScript = offlineHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
	ok(offlineScript !== undefined);
	const offlineApp = decodeXml(offlineHtml.match(/data-app="([^"]*)"/)?.[1] ?? '');
	const mainEl = { dataset: { app: offlineApp } };
	const h1El = { textContent: `Cannot reach ${offlineApp}` };
	const pEl = { textContent: 'Check your connection, then close and reopen the app.' };
	const offlineDoc = {
		documentElement: { lang: 'en' },
		title: `${offlineApp} unavailable`,
		querySelector: (selector: string) =>
			selector === 'main' ? mainEl : selector === 'h1' ? h1El : pEl
	};
	runInNewContext(offlineScript, { document: offlineDoc, navigator: { language: 'en-US' } });
	strictEqual(offlineDoc.documentElement.lang, 'en');
	strictEqual(offlineDoc.title, "Mericlean Cleaner's App unavailable");
	runInNewContext(offlineScript, { document: offlineDoc, navigator: { language: 'zh-Hans' } });
	strictEqual(offlineDoc.documentElement.lang, 'zh');
	strictEqual(offlineDoc.title, "Mericlean Cleaner's App 暂时不可用");
	strictEqual(h1El.textContent, "无法连接到 Mericlean Cleaner's App");
	strictEqual(pEl.textContent, '请检查网络连接，然后关闭并重新打开应用。');
});
