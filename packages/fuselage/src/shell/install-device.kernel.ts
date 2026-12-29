// Pure, zero-dependency device classification and canonical URL builder for the PWA phone installer.
// Shared by `/install`, `InstallPhoneDialog`, and `PersonalSettings`, and formally verified by
// `install-device.verify.tla.ts`.

export type IosInAppBrowser =
	| 'wechat'
	| 'whatsapp'
	| 'line'
	| 'instagram'
	| 'facebook'
	| 'telegram'
	| 'lark'
	| 'slack'
	| 'other';

export type IosOtherBrowser = 'chrome' | 'firefox' | 'edge' | 'other';

export type AndroidBrowser = 'chrome' | 'firefox' | 'samsung' | 'other';

export type InstallDeviceState =
	| { readonly kind: 'installed' }
	| { readonly kind: 'ios_in_app'; readonly app: IosInAppBrowser }
	| { readonly kind: 'ios_safari'; readonly formFactor: 'iphone' | 'ipad' }
	| { readonly kind: 'ios_other_browser'; readonly browser: IosOtherBrowser }
	| { readonly kind: 'android_prompt' }
	| { readonly kind: 'android_browser'; readonly browser: AndroidBrowser }
	| { readonly kind: 'desktop_prompt' }
	| { readonly kind: 'desktop_qr' };

export type InstallDeviceInput = {
	readonly userAgent: string;
	readonly platform: string;
	readonly maxTouchPoints: number;
	readonly standalone: boolean;
	readonly hasInstallPrompt: boolean;
};

const detectIosInApp = (ua: string): IosInAppBrowser | null => {
	if (/MicroMessenger/i.test(ua)) return 'wechat';
	if (/WhatsApp/i.test(ua)) return 'whatsapp';
	if (/\bLine\//i.test(ua)) return 'line';
	if (/Instagram/i.test(ua)) return 'instagram';
	if (/\b(?:FBAN|FBAV|FB_IAB|FBIOS)\b/i.test(ua)) return 'facebook';
	if (/\bTelegram/i.test(ua)) return 'telegram';
	if (/\b(?:Lark|Feishu)/i.test(ua)) return 'lark';
	if (/\bSlack/i.test(ua)) return 'slack';
	return null;
};

const detectIosOtherBrowser = (ua: string): IosOtherBrowser | null => {
	if (/\bCriOS\b/i.test(ua)) return 'chrome';
	if (/\bFxiOS\b/i.test(ua)) return 'firefox';
	if (/\bEdgiOS\b/i.test(ua)) return 'edge';
	if (/\bOPiOS\b/i.test(ua)) return 'other';
	return null;
};

const detectAndroidBrowser = (ua: string): AndroidBrowser => {
	if (/SamsungBrowser/i.test(ua)) return 'samsung';
	if (/\bFirefox\//i.test(ua)) return 'firefox';
	if (
		/\bChrome\//i.test(ua) &&
		!/\bEdgA\//i.test(ua) &&
		!/\bOPR\//i.test(ua) &&
		!/;\s*wv\)/i.test(ua) &&
		!/MicroMessenger/i.test(ua) &&
		!/\bLine\//i.test(ua) &&
		!/Instagram/i.test(ua) &&
		!/\b(?:FBAN|FBAV)\b/i.test(ua)
	) {
		return 'chrome';
	}
	return 'other';
};

/**
 * Classifies the active browser/device into the exact install surface to present:
 * standalone installed, iOS in-app WebView, iOS/iPadOS Safari, iOS third-party browser,
 * Android native install prompt or browser steps, or desktop install prompt / phone QR.
 */
export function classifyInstallDevice(input: InstallDeviceInput): InstallDeviceState {
	if (input.standalone) return { kind: 'installed' };

	const ua = input.userAgent;
	const platform = input.platform;
	const isAndroid = /\bAndroid\b/i.test(ua);
	const isIphoneUa = /\b(?:iPhone|iPod)\b/i.test(ua);
	const isIpadUa = /\biPad\b/i.test(ua);
	const isIpadDesktopMode =
		!isIphoneUa &&
		!isIpadUa &&
		!isAndroid &&
		input.maxTouchPoints > 1 &&
		(/\bMacintosh\b/i.test(ua) || /^MacIntel$/i.test(platform.trim()));

	if (isIphoneUa || isIpadUa || isIpadDesktopMode) {
		const inApp = detectIosInApp(ua);
		if (inApp !== null) return { kind: 'ios_in_app', app: inApp };

		const otherBrowser = detectIosOtherBrowser(ua);
		if (otherBrowser !== null) return { kind: 'ios_other_browser', browser: otherBrowser };

		if (/\bSafari\//i.test(ua)) {
			return {
				kind: 'ios_safari',
				formFactor: isIpadUa || isIpadDesktopMode ? 'ipad' : 'iphone'
			};
		}

		// iOS WebKit lacking `Safari/` and lacking CriOS/FxiOS/EdgiOS/OPiOS is an embedded WKWebView.
		return { kind: 'ios_in_app', app: 'other' };
	}

	if (isAndroid) {
		if (input.hasInstallPrompt) return { kind: 'android_prompt' };
		return { kind: 'android_browser', browser: detectAndroidBrowser(ua) };
	}

	if (input.hasInstallPrompt) return { kind: 'desktop_prompt' };
	return { kind: 'desktop_qr' };
}

const stripQueryAndFragment = (value: string): string => {
	const trimmed = value.trim();
	const q = trimmed.indexOf('?');
	const h = trimmed.indexOf('#');
	const cut = q === -1 ? h : h === -1 ? q : q < h ? q : h;
	return cut === -1 ? trimmed : trimmed.slice(0, cut);
};

/**
 * Returns the canonical workspace install URL `<origin><normalizedBase>/install` with zero
 * query parameters, fragments, or double slashes.
 */
export function buildInstallUrl(origin: string, basePath: string): string {
	const cleanOrigin = stripQueryAndFragment(origin).replace(/\/+$/, '');
	const cleanBase = stripQueryAndFragment(basePath)
		.replace(/\/+/g, '/')
		.replace(/^\/+|\/+$/g, '');
	const normalizedBase = cleanBase === '' ? '' : `/${cleanBase}`;
	return `${cleanOrigin}${normalizedBase}/install`;
}
