// Direct-import formal verification of production `install-device.kernel.ts`: what each device is offered, by name.
// Proves:
// 1. Every browser of a phone, tablet or computer gets the one surface written here, its own name on it, whether or not
//    the browser offers to install; an installed app is offered nothing.
// 2. The install address is the workspace's own, letter by letter, with its base path and without a query or a fragment.
import {
	buildInstallUrl,
	classifyInstallDevice,
	type InstallDeviceInput,
	type InstallDeviceState
} from './install-device.kernel.ts';

type Device = Pick<InstallDeviceInput, 'userAgent' | 'platform' | 'maxTouchPoints'> & {
	readonly offers: string;
	/** What it is offered when its browser can install by itself; the same thing unless said. */
	readonly withPrompt?: string;
};

const iphone = (browser: string, offers: string): Device => ({
	userAgent: `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${browser}`,
	platform: 'iPhone',
	maxTouchPoints: 5,
	offers
});
const ipad = (browser: string, offers: string): Device => ({
	...iphone('', offers),
	userAgent: `Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${browser}`,
	platform: 'iPad'
});
const android = (system: string, browser: string, offers: string): Device => ({
	userAgent: `Mozilla/5.0 (Linux; Android 14; ${system}) AppleWebKit/537.36 (KHTML, like Gecko) ${browser}`,
	platform: 'Linux armv8l',
	maxTouchPoints: 5,
	offers,
	withPrompt: 'android_prompt'
});
const mac = (touch: number, browser: string, offers: string, withPrompt?: string): Device => ({
	userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) ${browser}`,
	platform: 'MacIntel',
	maxTouchPoints: touch,
	offers,
	...(withPrompt === undefined ? {} : { withPrompt })
});
const SAFARI = 'Version/18.0 Mobile/15E148 Safari/604.1';
const CHROME = 'Chrome/128.0.0.0 Mobile Safari/537.36';

const DEVICES = {
	'iPhone Safari': iphone(SAFARI, 'ios_safari iphone'),
	'iPod Safari': {
		...iphone('', 'ios_safari iphone'),
		userAgent: `Mozilla/5.0 (iPod touch; CPU OS 15_0 like Mac OS X) AppleWebKit/605.1.15 ${SAFARI}`,
		platform: 'iPod'
	},
	'iPhone WeChat': iphone('Mobile/15E148 MicroMessenger/8.0.50 Safari/604.1', 'ios_in_app wechat'),
	'iPhone WhatsApp': iphone('Mobile/15E148 WhatsApp/2.24.18 Safari/604.1', 'ios_in_app whatsapp'),
	'iPhone Line': iphone('Mobile/15E148 Safari/604.1 Line/14.8.0', 'ios_in_app line'),
	'iPhone Instagram': iphone('Mobile/21F79 Instagram 340.0.0.0', 'ios_in_app instagram'),
	'iPhone Facebook': iphone('Mobile/21F79 [FBAN/FBIOS;FBAV/470.0.0]', 'ios_in_app facebook'),
	'iPhone Telegram': iphone('Mobile/15E148 Telegram/10.0 Safari/604.1', 'ios_in_app telegram'),
	'iPhone Feishu': iphone('Mobile/15E148 Feishu/7.20 Safari/604.1', 'ios_in_app lark'),
	'iPhone Lark': iphone('Mobile/15E148 Lark/7.20 Safari/604.1', 'ios_in_app lark'),
	'iPhone Slack': iphone('Mobile/15E148 Slack/24.07 Safari/604.1', 'ios_in_app slack'),
	'iPhone web view of no name': iphone('Mobile/15E148', 'ios_in_app other'),
	'iPhone Chrome': iphone('CriOS/128.0.0.0 Mobile/15E148 Safari/604.1', 'ios_other_browser chrome'),
	'iPhone Firefox': iphone(
		'FxiOS/128.0 Mobile/15E148 Safari/605.1.15',
		'ios_other_browser firefox'
	),
	'iPhone Edge': iphone(
		'Version/18.0 EdgiOS/128.0.0.0 Mobile/15E148 Safari/605.1.15',
		'ios_other_browser edge'
	),
	'iPhone Opera': iphone('OPiOS/16.0.0 Mobile/15E148 Safari/9537.53', 'ios_other_browser other'),
	'iPad Safari': ipad(SAFARI, 'ios_safari ipad'),
	'iPad Chrome': ipad('CriOS/128.0.0.0 Mobile/15E148 Safari/604.1', 'ios_other_browser chrome'),
	'iPad as a Mac': mac(5, 'Version/18.0 Safari/605.1.15', 'ios_safari ipad'),
	'iPad as a Mac, Chrome': mac(5, 'CriOS/128.0.0.0 Safari/605.1.15', 'ios_other_browser chrome'),
	'iPad as a Mac, WeChat': mac(5, 'MicroMessenger/8.0.50 Safari/605.1.15', 'ios_in_app wechat'),
	'iPad as a Mac by its platform alone': {
		...mac(2, '', 'ios_safari ipad'),
		userAgent: 'Mozilla/5.0 AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
		platform: ' MacIntel '
	},
	'Android Chrome': android('Pixel 8', CHROME, 'android_browser chrome'),
	'Android Firefox': {
		...android('', '', 'android_browser firefox'),
		userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0'
	},
	'Android Samsung': android(
		'SM-S918B',
		`SamsungBrowser/25.0 ${CHROME}`,
		'android_browser samsung'
	),
	'Android Edge': android('Pixel 8', `${CHROME} EdgA/128.0.0.0`, 'android_browser other'),
	'Android Opera': android('Pixel 8', `${CHROME} OPR/84.0.0.0`, 'android_browser other'),
	'Android web view': android('Pixel 8; wv', `Version/4.0 ${CHROME}`, 'android_browser other'),
	'Android WeChat': android('Pixel 8', `${CHROME} MicroMessenger/8.0.50`, 'android_browser other'),
	'Android Line': android('Pixel 8', `${CHROME} Line/14.8.0`, 'android_browser other'),
	'Android Instagram': android('Pixel 8', `${CHROME} Instagram 340.0.0.0`, 'android_browser other'),
	'Android Facebook': android(
		'Pixel 8',
		`${CHROME} [FBAN/FB4A;FBAV/470.0]`,
		'android_browser other'
	),
	'Android browser of no name': android('Pixel 8', 'Mobile Safari/537.36', 'android_browser other'),
	// a Mac showing a page as a phone would names its own platform
	'iPhone shown on a Mac': { ...iphone(SAFARI, 'ios_safari iphone'), platform: 'MacIntel' },
	'Android shown on a Mac': {
		...android('Pixel 8', CHROME, 'android_browser chrome'),
		platform: 'MacIntel'
	},
	'Mac Safari': mac(0, 'Version/18.0 Safari/605.1.15', 'desktop_qr', 'desktop_prompt'),
	'Mac with one touch point': mac(
		1,
		'Version/18.0 Safari/605.1.15',
		'desktop_qr',
		'desktop_prompt'
	),
	'Windows with a touch screen': {
		userAgent:
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
		platform: 'Win32',
		maxTouchPoints: 10,
		offers: 'desktop_qr',
		withPrompt: 'desktop_prompt'
	}
} satisfies Readonly<Record<string, Device>>;

type Address = readonly [origin: string, base: string, url: string];
const ADDRESSES = {
	'no base': ['https://acme.norbital.app', '', 'https://acme.norbital.app/install'],
	'a base': ['https://norbital.app', '/acme', 'https://norbital.app/acme/install'],
	'a base without its slash': [
		'https://norbital.app',
		'acme/',
		'https://norbital.app/acme/install'
	],
	'a base of two steps, slashes doubled': [
		'https://norbital.app///',
		'///acme//team///',
		'https://norbital.app/acme/team/install'
	],
	'a port': ['http://localhost:5173/', '/', 'http://localhost:5173/install'],
	'a query alone': [
		'https://norbital.app/?utm=1',
		'/acme?a=b',
		'https://norbital.app/acme/install'
	],
	'a fragment alone': [
		'https://norbital.app/#top',
		'/acme#here',
		'https://norbital.app/acme/install'
	],
	'a query, then a fragment': [
		'https://norbital.app/?utm=1#top',
		'/acme/?a=b#here',
		'https://norbital.app/acme/install'
	],
	'a fragment that holds a question': [
		'https://norbital.app/#top?utm=1',
		'/acme/#here?a=b',
		'https://norbital.app/acme/install'
	],
	'nothing but a query and a fragment': ['?utm=1', '#here', '/install'],
	'blanks around both': [' https://norbital.app ', ' /acme ', 'https://norbital.app/acme/install'],
	'no origin yet': ['', '/acme/', '/acme/install'],
	'neither yet': ['', '', '/install']
} satisfies Readonly<Record<string, Address>>;

let device: keyof typeof DEVICES = 'Mac Safari';
let prompt = false;
let installed = false;
let address: keyof typeof ADDRESSES = 'no base';

export function open(next: keyof typeof DEVICES, hasPrompt: boolean, standalone: boolean) {
	device = next;
	prompt = hasPrompt;
	installed = standalone;
	address = 'no base';
}
export function ask(next: keyof typeof ADDRESSES) {
	device = 'Mac Safari';
	prompt = false;
	installed = false;
	address = next;
}

const said = (state: InstallDeviceState): string => {
	switch (state.kind) {
		case 'ios_in_app':
			return `ios_in_app ${state.app}`;
		case 'ios_safari':
			return `ios_safari ${state.formFactor}`;
		case 'ios_other_browser':
		case 'android_browser':
			return `${state.kind} ${state.browser}`;
		case 'installed':
		case 'android_prompt':
		case 'desktop_prompt':
		case 'desktop_qr':
			return state.kind;
	}
};

export function everyDeviceIsOfferedItsOwnWayToInstall() {
	const { userAgent, platform, maxTouchPoints, offers, withPrompt }: Device = DEVICES[device];
	const state = classifyInstallDevice({
		userAgent,
		platform,
		maxTouchPoints,
		standalone: installed,
		hasInstallPrompt: prompt
	});
	return said(state) === (installed ? 'installed' : prompt ? (withPrompt ?? offers) : offers);
}

export function everyInstallAddressIsTheWorkspacesOwn() {
	const [origin, base, url]: Address = ADDRESSES[address];
	return buildInstallUrl(origin, base) === url;
}
