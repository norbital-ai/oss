// Direct-import formal verification of production `install-device.kernel.ts`.
// Proves standalone mode always classifies as `installed`, iOS and iPadOS desktop-mode never fall into
// Android or Desktop states, iOS in-app WKWebViews always produce `ios_in_app`, native install prompts
// route Android/Desktop cleanly, and `buildInstallUrl` always produces a canonical `/install` URL.
import {
	buildInstallUrl,
	classifyInstallDevice,
	type InstallDeviceInput
} from './install-device.kernel.ts';

type DeviceProfile =
	| 'iphone_safari'
	| 'ipad_safari'
	| 'ipados_desktop_safari'
	| 'iphone_wechat'
	| 'iphone_whatsapp'
	| 'iphone_line'
	| 'iphone_instagram'
	| 'iphone_facebook'
	| 'iphone_telegram'
	| 'iphone_lark'
	| 'iphone_slack'
	| 'iphone_wkwebview'
	| 'iphone_chrome'
	| 'iphone_firefox'
	| 'iphone_edge'
	| 'iphone_opera'
	| 'android_chrome'
	| 'android_firefox'
	| 'android_samsung'
	| 'android_other'
	| 'desktop_chrome'
	| 'desktop_safari';

type UrlCase =
	'root' | 'trailing_slash' | 'subpath' | 'subpath_slashes' | 'dirty_query_hash' | 'empty_origin';

let profile: DeviceProfile = 'desktop_chrome';
let standalone = false;
let hasInstallPrompt = false;
let urlCase: UrlCase = 'root';

const profileBase = (
	p: DeviceProfile
): Pick<InstallDeviceInput, 'userAgent' | 'platform' | 'maxTouchPoints'> => {
	switch (p) {
		case 'iphone_safari':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'ipad_safari':
			return {
				userAgent:
					'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
				platform: 'iPad',
				maxTouchPoints: 5
			};
		case 'ipados_desktop_safari':
			return {
				userAgent:
					'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
				platform: 'MacIntel',
				maxTouchPoints: 5
			};
		case 'iphone_wechat':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_whatsapp':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/2.24.18 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_line':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1 Line/14.8.0',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_instagram':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F79 Instagram 340.0.0.0',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_facebook':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F79 [FBAN/FBIOS;FBAV/470.0.0]',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_telegram':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Telegram/10.0 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_lark':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Feishu/7.20 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_slack':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Slack/24.07 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_wkwebview':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_chrome':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.0.0 Mobile/15E148 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_firefox':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/605.1.15',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_edge':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/128.0.0.0 Mobile/15E148 Safari/605.1.15',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'iphone_opera':
			return {
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OPiOS/16.0.0 Mobile/15E148 Safari/9537.53',
				platform: 'iPhone',
				maxTouchPoints: 5
			};
		case 'android_chrome':
			return {
				userAgent:
					'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
				platform: 'Linux armv8l',
				maxTouchPoints: 5
			};
		case 'android_firefox':
			return {
				userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0',
				platform: 'Linux armv8l',
				maxTouchPoints: 5
			};
		case 'android_samsung':
			return {
				userAgent:
					'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
				platform: 'Linux armv8l',
				maxTouchPoints: 5
			};
		case 'android_other':
			return {
				userAgent:
					'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36 EdgA/128.0.0.0',
				platform: 'Linux armv8l',
				maxTouchPoints: 5
			};
		case 'desktop_chrome':
			return {
				userAgent:
					'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
				platform: 'MacIntel',
				maxTouchPoints: 0
			};
		case 'desktop_safari':
			return {
				userAgent:
					'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
				platform: 'MacIntel',
				maxTouchPoints: 0
			};
	}
};

const isIosProfile = (p: DeviceProfile): boolean =>
	p.startsWith('iphone_') || p === 'ipad_safari' || p === 'ipados_desktop_safari';

const isIosInAppProfile = (p: DeviceProfile): boolean =>
	p === 'iphone_wechat' ||
	p === 'iphone_whatsapp' ||
	p === 'iphone_line' ||
	p === 'iphone_instagram' ||
	p === 'iphone_facebook' ||
	p === 'iphone_telegram' ||
	p === 'iphone_lark' ||
	p === 'iphone_slack' ||
	p === 'iphone_wkwebview';

const isAndroidProfile = (p: DeviceProfile): boolean => p.startsWith('android_');

const isDesktopProfile = (p: DeviceProfile): boolean => p.startsWith('desktop_');

const currentState = () =>
	classifyInstallDevice({
		...profileBase(profile),
		standalone,
		hasInstallPrompt
	});

const currentUrl = (): string => {
	switch (urlCase) {
		case 'root':
			return buildInstallUrl('https://acme.norbital.app', '');
		case 'trailing_slash':
			return buildInstallUrl('https://acme.norbital.app/', '/');
		case 'subpath':
			return buildInstallUrl('https://acme.norbital.app', '/acme');
		case 'subpath_slashes':
			return buildInstallUrl('https://acme.norbital.app///', '///acme//team///');
		case 'dirty_query_hash':
			return buildInstallUrl('https://acme.norbital.app/?utm=1#top', '/acme/?foo=bar#frag');
		case 'empty_origin':
			return buildInstallUrl('', '/acme/');
	}
};

export function setProfile(next: DeviceProfile) {
	profile = next;
}
export function setStandalone(next: boolean) {
	standalone = next;
}
export function setPrompt(next: boolean) {
	hasInstallPrompt = next;
}
export function setUrlCase(next: UrlCase) {
	urlCase = next;
}

export function standaloneAlwaysInstalled() {
	const state = currentState();
	if (standalone) return state.kind === 'installed';
	return state.kind !== 'installed';
}

export function iosNeverAndroidOrDesktop() {
	if (standalone) return true;
	const state = currentState();
	if (!isIosProfile(profile)) return true;
	if (
		state.kind === 'android_prompt' ||
		state.kind === 'android_browser' ||
		state.kind === 'desktop_prompt' ||
		state.kind === 'desktop_qr'
	) {
		return false;
	}
	if (profile === 'ipados_desktop_safari' || profile === 'ipad_safari') {
		return state.kind === 'ios_safari' && state.formFactor === 'ipad';
	}
	if (profile === 'iphone_safari') {
		return state.kind === 'ios_safari' && state.formFactor === 'iphone';
	}
	return true;
}

export function iosInAppAlwaysDetected() {
	if (standalone || !isIosInAppProfile(profile)) return true;
	return currentState().kind === 'ios_in_app';
}

export function installPromptRoutesAndroidAndDesktop() {
	if (standalone) return true;
	const state = currentState();
	if (isAndroidProfile(profile)) {
		return hasInstallPrompt ? state.kind === 'android_prompt' : state.kind === 'android_browser';
	}
	if (isDesktopProfile(profile)) {
		return hasInstallPrompt ? state.kind === 'desktop_prompt' : state.kind === 'desktop_qr';
	}
	return true;
}

export function installUrlAlwaysCanonical() {
	const url = currentUrl();
	return (
		url.endsWith('/install') &&
		!url.includes('//install') &&
		!url.includes('?') &&
		!url.includes('#')
	);
}
