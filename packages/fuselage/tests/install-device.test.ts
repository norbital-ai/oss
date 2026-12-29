import { describe, expect, it } from '@effect/vitest';
import {
	buildInstallUrl,
	classifyInstallDevice,
	type InstallDeviceInput
} from '../src/shell/install-device.kernel.ts';

const device = (overrides: Partial<InstallDeviceInput>): InstallDeviceInput => ({
	userAgent:
		'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
	platform: 'MacIntel',
	maxTouchPoints: 0,
	standalone: false,
	hasInstallPrompt: false,
	...overrides
});

describe('classifyInstallDevice', () => {
	it('always returns installed when standalone is true regardless of UA or prompt', () => {
		const cases: readonly InstallDeviceInput[] = [
			device({
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5,
				standalone: true
			}),
			device({
				userAgent:
					'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50 Safari/604.1',
				platform: 'iPhone',
				maxTouchPoints: 5,
				standalone: true,
				hasInstallPrompt: true
			}),
			device({
				userAgent:
					'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
				platform: 'Linux armv8l',
				maxTouchPoints: 5,
				standalone: true,
				hasInstallPrompt: true
			}),
			device({ standalone: true, hasInstallPrompt: true })
		];
		for (const input of cases) {
			expect(classifyInstallDevice(input)).toEqual({ kind: 'installed' });
		}
	});

	it('classifies iPhone Safari, iPad Safari, and iPadOS desktop-mode Safari', () => {
		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
					platform: 'iPhone',
					maxTouchPoints: 5
				})
			)
		).toEqual({ kind: 'ios_safari', formFactor: 'iphone' });

		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
					platform: 'iPad',
					maxTouchPoints: 5
				})
			)
		).toEqual({ kind: 'ios_safari', formFactor: 'ipad' });

		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
					platform: 'MacIntel',
					maxTouchPoints: 5
				})
			)
		).toEqual({ kind: 'ios_safari', formFactor: 'ipad' });

		// Desktop macOS Safari has maxTouchPoints 0 and must remain desktop_qr
		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
					platform: 'MacIntel',
					maxTouchPoints: 0
				})
			)
		).toEqual({ kind: 'desktop_qr' });
	});

	it('detects named and generic iOS in-app WKWebViews even when Safari/ is present', () => {
		const inAppCases: readonly [string, string][] = [
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50 Safari/604.1',
				'wechat'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 WhatsApp/2.24.18 Safari/604.1',
				'whatsapp'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari/604.1 Line/14.8.0',
				'line'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F79 Instagram 340.0.0.0',
				'instagram'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21F79 [FBAN/FBIOS;FBAV/470.0.0]',
				'facebook'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Telegram/10.0 Safari/604.1',
				'telegram'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Feishu/7.20 Safari/604.1',
				'lark'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Lark/7.20 Safari/604.1',
				'lark'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Slack/24.07 Safari/604.1',
				'slack'
			],
			[
				'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
				'other'
			]
		];

		for (const [userAgent, app] of inAppCases) {
			expect(
				classifyInstallDevice(
					device({
						userAgent,
						platform: 'iPhone',
						maxTouchPoints: 5,
						hasInstallPrompt: true
					})
				)
			).toEqual({ kind: 'ios_in_app', app });
		}
	});

	it('classifies third-party iOS browsers (Chrome, Firefox, Edge, Opera)', () => {
		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128.0.0.0 Mobile/15E148 Safari/604.1',
					platform: 'iPhone',
					maxTouchPoints: 5
				})
			)
		).toEqual({ kind: 'ios_other_browser', browser: 'chrome' });

		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/605.1.15',
					platform: 'iPhone',
					maxTouchPoints: 5
				})
			)
		).toEqual({ kind: 'ios_other_browser', browser: 'firefox' });

		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 EdgiOS/128.0.0.0 Mobile/15E148 Safari/605.1.15',
					platform: 'iPhone',
					maxTouchPoints: 5
				})
			)
		).toEqual({ kind: 'ios_other_browser', browser: 'edge' });

		expect(
			classifyInstallDevice(
				device({
					userAgent:
						'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OPiOS/16.0.0 Mobile/15E148 Safari/9537.53',
					platform: 'iPhone',
					maxTouchPoints: 5
				})
			)
		).toEqual({ kind: 'ios_other_browser', browser: 'other' });
	});

	it('classifies Android prompt and manual browser fallbacks (Chrome, Firefox, Samsung, other)', () => {
		const chromeUa =
			'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
		const edgeUa =
			'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36 EdgA/128.0.0.0';
		const firefoxUa = 'Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0';
		const samsungUa =
			'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36';

		expect(
			classifyInstallDevice(
				device({
					userAgent: chromeUa,
					platform: 'Linux armv8l',
					maxTouchPoints: 5,
					hasInstallPrompt: true
				})
			)
		).toEqual({ kind: 'android_prompt' });

		expect(
			classifyInstallDevice(
				device({
					userAgent: edgeUa,
					platform: 'Linux armv8l',
					maxTouchPoints: 5,
					hasInstallPrompt: true
				})
			)
		).toEqual({ kind: 'android_prompt' });

		expect(
			classifyInstallDevice(
				device({
					userAgent: chromeUa,
					platform: 'Linux armv8l',
					maxTouchPoints: 5,
					hasInstallPrompt: false
				})
			)
		).toEqual({ kind: 'android_browser', browser: 'chrome' });

		expect(
			classifyInstallDevice(
				device({
					userAgent: firefoxUa,
					platform: 'Linux armv8l',
					maxTouchPoints: 5,
					hasInstallPrompt: false
				})
			)
		).toEqual({ kind: 'android_browser', browser: 'firefox' });

		expect(
			classifyInstallDevice(
				device({
					userAgent: samsungUa,
					platform: 'Linux armv8l',
					maxTouchPoints: 5,
					hasInstallPrompt: false
				})
			)
		).toEqual({ kind: 'android_browser', browser: 'samsung' });

		expect(
			classifyInstallDevice(
				device({
					userAgent: edgeUa,
					platform: 'Linux armv8l',
					maxTouchPoints: 5,
					hasInstallPrompt: false
				})
			)
		).toEqual({ kind: 'android_browser', browser: 'other' });
	});

	it('classifies Desktop with and without native install prompt', () => {
		expect(classifyInstallDevice(device({ hasInstallPrompt: true }))).toEqual({
			kind: 'desktop_prompt'
		});
		expect(classifyInstallDevice(device({ hasInstallPrompt: false }))).toEqual({
			kind: 'desktop_qr'
		});
	});
});

describe('buildInstallUrl', () => {
	it('produces canonical /install URLs with zero double slashes, query params, or fragments', () => {
		expect(buildInstallUrl('https://acme.norbital.app', '')).toBe(
			'https://acme.norbital.app/install'
		);
		expect(buildInstallUrl('https://acme.norbital.app/', '/')).toBe(
			'https://acme.norbital.app/install'
		);
		expect(buildInstallUrl('https://acme.norbital.app///', '///')).toBe(
			'https://acme.norbital.app/install'
		);
		expect(buildInstallUrl('https://acme.norbital.app', '/acme')).toBe(
			'https://acme.norbital.app/acme/install'
		);
		expect(buildInstallUrl('https://acme.norbital.app/', '/acme/')).toBe(
			'https://acme.norbital.app/acme/install'
		);
		expect(buildInstallUrl('https://acme.norbital.app', 'acme//team/')).toBe(
			'https://acme.norbital.app/acme/team/install'
		);
		expect(buildInstallUrl('https://acme.norbital.app/?utm=1#top', '/acme?foo=bar#hash')).toBe(
			'https://acme.norbital.app/acme/install'
		);
		expect(buildInstallUrl('', '')).toBe('/install');
		expect(buildInstallUrl('', '/acme/')).toBe('/acme/install');
	});
});
