// Native Device take precedence; permission refusal never switches providers.
import { Effect, Schema } from 'effect';
import type { Access, DeviceApi } from '../page/device.ts';
import type { DeviceRequirement } from '../decl/runtime/app.ts';

export type DeviceAccessState = {
	readonly state: Access | 'unsupported';
	readonly settings: boolean;
};
export class DeviceAccessFailure extends Schema.TaggedError<DeviceAccessFailure>()(
	'DeviceAccessFailure',
	{
		operation: Schema.String,
		message: Schema.String
	}
) {}
export type DeviceAccess = {
	check(requirement: DeviceRequirement): Effect.Effect<DeviceAccessState>;
	request(requirement: DeviceRequirement): Effect.Effect<void, DeviceAccessFailure>;
	open_settings(requirement: DeviceRequirement): Effect.Effect<void, DeviceAccessFailure>;
};
const invoke = <A>(operation: string, promise: () => Promise<A>) =>
	Effect.tryPromise({
		try: promise,
		catch: (cause) =>
			new DeviceAccessFailure({
				operation,
				message: cause instanceof Error ? cause.message : String(cause)
			})
	}).pipe(
		Effect.tapError((error) => Effect.logWarning(`Device access ${operation} failed`, error))
	);
const probe = <A>(operation: string, promise: () => Promise<A>, fallback: A) =>
	invoke(operation, promise).pipe(
		Effect.catchTag('DeviceAccessFailure', () => Effect.succeed(fallback))
	);
const query = (name: PermissionName) =>
	typeof navigator === 'undefined' || navigator.permissions === undefined
		? Effect.succeed<Access | null>(null)
		: probe<PermissionStatus | null>(
				'permissions.query',
				() => navigator.permissions.query({ name }),
				null
			).pipe(Effect.map((status) => status?.state ?? null));
const proven = new Set<'camera' | 'location'>();
const position = (geo: Geolocation) =>
	Effect.callback<boolean>((resume) => {
		geo.getCurrentPosition(
			() => resume(Effect.succeed(true)),
			() => resume(Effect.succeed(false)),
			{ timeout: 15_000 }
		);
	});

export function deviceAccess(device: DeviceApi): DeviceAccess {
	const geo = device.geolocation;
	const notify = typeof Notification !== 'undefined';
	const camera =
		typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia !== undefined;
	const native = (requirement: DeviceRequirement) =>
		requirement === 'notifications'
			? device.notifications
			: requirement === 'camera'
				? device.camera
				: undefined;
	const check = (requirement: DeviceRequirement) =>
		Effect.gen(function* () {
			const permission = native(requirement);
			if (permission !== undefined)
				return {
					state: yield* probe<Access>('native.status', () => permission.status(), 'prompt'),
					settings: true
				};
			if (requirement === 'location' || requirement === 'location:background') {
				if (geo === undefined) return { state: 'unsupported' as const, settings: false };
				const backgroundPermission = geo.background;
				if (geo.source === 'native' && backgroundPermission !== undefined) {
					const background = yield* probe(
						'background.status',
						() => backgroundPermission.status(),
						{ enabled: false, always: false }
					);
					if (requirement === 'location:background' && background.enabled && !background.always)
						return { state: 'denied' as const, settings: true };
					if (background.enabled && (background.always || requirement === 'location'))
						return { state: 'granted' as const, settings: true };
				}
				return {
					state: proven.has('location')
						? ('granted' as const)
						: ((yield* query('geolocation')) ?? 'prompt'),
					settings: geo.source === 'native'
				};
			}
			if (requirement === 'notifications')
				return notify
					? {
							state:
								Notification.permission === 'default'
									? ('prompt' as const)
									: Notification.permission,
							settings: false
						}
					: { state: 'unsupported' as const, settings: false };
			if (!camera) return { state: 'unsupported' as const, settings: false };
			return {
				state: proven.has('camera') ? ('granted' as const) : ((yield* query('camera')) ?? 'prompt'),
				settings: false
			};
		});
	const request = (requirement: DeviceRequirement): Effect.Effect<void, DeviceAccessFailure> =>
		Effect.gen(function* () {
			const permission = native(requirement);
			if (permission !== undefined) {
				yield* invoke<Access>('native.request', () => permission.request());
				return;
			}
			if (requirement === 'location' || requirement === 'location:background') {
				if (geo !== undefined && (yield* position(geo.api))) proven.add('location');
				return;
			}
			if (requirement === 'notifications') {
				if (notify) yield* invoke('notifications.request', () => Notification.requestPermission());
				return;
			}
			if (!camera) return;
			const stream = yield* invoke<MediaStream>('camera.request', () =>
				navigator.mediaDevices.getUserMedia({ video: true })
			);
			proven.add('camera');
			for (const track of stream.getTracks()) track.stop();
		});
	const open_settings = (
		requirement: DeviceRequirement
	): Effect.Effect<void, DeviceAccessFailure> => {
		const permission = native(requirement);
		if (permission !== undefined)
			return invoke('native.open_settings', () => permission.open_settings()).pipe(Effect.asVoid);
		const background = geo?.background;
		return (requirement === 'location' || requirement === 'location:background') &&
			background !== undefined
			? invoke('background.open_settings', () => background.open_settings()).pipe(Effect.asVoid)
			: Effect.void;
	};
	const table: Record<
		DeviceRequirement,
		{
			check: Effect.Effect<DeviceAccessState>;
			request: Effect.Effect<void, DeviceAccessFailure>;
			open_settings: Effect.Effect<void, DeviceAccessFailure>;
		}
	> = {
		camera: {
			check: check('camera'),
			request: request('camera'),
			open_settings: open_settings('camera')
		},
		location: {
			check: check('location'),
			request: request('location'),
			open_settings: open_settings('location')
		},
		'location:background': {
			check: check('location:background'),
			request: request('location:background'),
			open_settings: open_settings('location:background')
		},
		notifications: {
			check: check('notifications'),
			request: request('notifications'),
			open_settings: open_settings('notifications')
		}
	};
	return {
		check: (requirement) => table[requirement].check,
		request: (requirement) => table[requirement].request,
		open_settings: (requirement) => table[requirement].open_settings
	};
}
