import { Effect, FileSystem, Path, Schema } from 'effect';
import { pathToFileURL } from 'node:url';
import {
	isTrustedOnHost,
	isValidAppId,
	isValidHostPattern,
	isValidIosTeamId,
	isValidSemverVersion,
	validateAddressProblem,
	validateHostOriginProblem,
	validateOriginConsistency
} from './config.kernel.ts';

/** An app configuration that does not decode, or a config file that does not load. */
export class AppConfigInvalid extends Schema.TaggedError<AppConfigInvalid>()('AppConfigInvalid', {
	message: Schema.String
}) {}

/**
 * True when `url` is on an origin `host` trusts: the host origin itself, or the same scheme and port on a subdomain
 * of the host's hostname. The native layers and the device runtime apply the same rule.
 */
export const onHost = (host: URL, url: URL): boolean => isTrustedOnHost(host, url);

const Hex = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/));
const Purpose = Schema.NonEmptyString;
/** A host name, or `*.` and a host name for its subdomains. */
const Host = Schema.String.check(
	Schema.makeFilter((value: string) =>
		isValidHostPattern(value) ? undefined : 'must be a hostname or wildcard subdomain pattern'
	)
);

const Fields = Schema.Struct({
	/** The iOS bundle id and the Android application id. Java package rules: dot-separated identifiers. */
	id: Schema.String.check(
		Schema.makeFilter((value: string) =>
			isValidAppId(value) ? undefined : 'id must be dot-separated Java package identifiers'
		)
	),
	name: Schema.NonEmptyString,
	description: Schema.String,
	/** The store version, `major.minor.patch`. */
	version: Schema.String.check(
		Schema.makeFilter((value: string) =>
			isValidSemverVersion(value) ? undefined : 'version must match major.minor.patch'
		)
	),
	/** The monotonically increasing build number (iOS CFBundleVersion, Android versionCode). */
	build: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
	/** A 1024×1024 PNG, relative to the app directory. */
	icon: Schema.NonEmptyString,
	splash: Schema.optionalKey(
		Schema.Struct({ color: Hex, image: Schema.optionalKey(Schema.NonEmptyString) })
	),
	theme_color: Schema.optionalKey(Hex),
	/** The server the app belongs to, as an origin: a Norbital platform origin or a self-hosted Fuselage server. */
	host: Schema.String.check(Schema.makeFilter(validateHostOriginProblem)),
	/** The initial page, without pinning the app to its origin. Defaults to `workspace`, else `host`. */
	start: Schema.optionalKey(
		Schema.String.check(
			Schema.makeFilter((value: string) => validateAddressProblem('start', value))
		)
	),
	/**
	 * Pins the app to one workspace page, path included, e.g. `https://acme.workspaces.norbital.ai/app/cleaner/jobs`.
	 * Unset, the app starts at `host` and moves between every workspace on it.
	 */
	workspace: Schema.optionalKey(
		Schema.String.check(
			Schema.makeFilter((value: string) => validateAddressProblem('workspace', value))
		)
	),
	/** Extra hosts the WebView may stay on; everything else opens in the system browser. */
	allow_navigation: Schema.optionalKey(Schema.Array(Host)),
	capabilities: Schema.Struct({
		location: Schema.optionalKey(Schema.Struct({ background: Schema.Boolean, purpose: Purpose })),
		notifications: Schema.optionalKey(Schema.Boolean),
		camera: Schema.optionalKey(Schema.Struct({ purpose: Purpose })),
		microphone: Schema.optionalKey(Schema.Struct({ purpose: Purpose }))
	}),
	ios: Schema.Struct({
		team_id: Schema.String.check(
			Schema.makeFilter((value: string) =>
				isValidIosTeamId(value) ? undefined : 'team_id must be 10 uppercase alphanumeric characters'
			)
		),
		aps_environment: Schema.Literals(['development', 'production'])
	}),
	android: Schema.Struct({
		/** A PEM certificate authority the debug build also trusts (a local HTTPS host); release builds never carry it. */
		debug_ca: Schema.optionalKey(Schema.NonEmptyString)
	})
});

export const AppConfig = Fields.check(
	Schema.makeFilter((config: typeof Fields.Type) =>
		validateOriginConsistency({
			host: config.host,
			workspace: config.workspace,
			start: config.start
		})
	)
);
export type AppConfig = typeof AppConfig.Type;

/** Types a `norbital.app.ts` default export; the CLI validates it when it loads the file. */
export const define_app = (config: typeof AppConfig.Encoded): typeof AppConfig.Encoded => config;

const CONFIG_FILES = ['norbital.app.ts', 'norbital.app.json'] as const;

const Module = Schema.Struct({ default: Schema.Unknown });

/** The decoded configuration of the app in `directory`. */
export const loadApp = Effect.fn('AppShell.loadApp')(
	function* (directory: string) {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		for (const name of CONFIG_FILES) {
			const file = path.join(directory, name);
			if (!(yield* fs.exists(file))) continue;
			const input =
				name === 'norbital.app.json'
					? yield* fs
							.readFileString(file)
							.pipe(
								Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown)))
							)
					: yield* Effect.tryPromise((): Promise<unknown> => import(pathToFileURL(file).href)).pipe(
							Effect.flatMap(Schema.decodeUnknownEffect(Module)),
							Effect.map((module) => module.default)
						);
			return yield* Schema.decodeUnknownEffect(AppConfig, { onExcessProperty: 'error' })(
				input
			).pipe(
				Effect.mapError((error) => new AppConfigInvalid({ message: `${file}: ${error.message}` }))
			);
		}
		return yield* new AppConfigInvalid({
			message: `${directory} has no ${CONFIG_FILES.join(' or ')}; run \`norbital-app init\`.`
		});
	},
	Effect.mapError((error) =>
		error instanceof AppConfigInvalid ? error : new AppConfigInvalid({ message: error.message })
	)
);
