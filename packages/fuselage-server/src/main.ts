#!/usr/bin/env node
import { Config, Console, Effect, FileSystem, Layer, Option, Schema } from 'effect';
import { Argument, Command, Flag } from 'effect/cli';
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { ServerError, ServerLive } from './server.ts';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** `--trust-proxy`: a comma list of CIDRs. */
const cidrs = (list: string) =>
	Effect.forEach(
		list
			.split(',')
			.map((s) => s.trim())
			.filter((s) => s !== ''),
		(c) => {
			const [net = '', bits] = c.split('/');
			const v = isIP(net);
			return v === 0 ||
				(bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= (v === 6 ? 128 : 32)))
				? Effect.fail(
						new ServerError({
							code: 'invalid_spec',
							message: `--trust-proxy: '${c}' is not a CIDR`
						})
					)
				: Effect.succeed(c);
		}
	);
/**
 * `fuselage-server [workspace]`: serves the workspace's built release (`.norbital/bundle`, or `--artifact`) on the Fuselage it
 * installed, with its `norbital.host.ts` (or `--host=<file>`). A workspace without a host file is Colony's to serve.
 */
const command = Command.make(
	'fuselage-server',
	{
		workspace: Argument.String('workspace').pipe(Argument.withDefault('.')),
		hostFile: Flag.String('host').pipe(Flag.optional),
		artifact: Flag.String('artifact').pipe(Flag.optional),
		listen: Flag.String('listen').pipe(Flag.withDefault('127.0.0.1')),
		port: Flag.Int('port').pipe(Flag.withDefault(3100)),
		trustProxy: Flag.String('trust-proxy').pipe(Flag.optional),
		founder: Flag.String('founder').pipe(Flag.optional),
		seed: Flag.String('seed').pipe(Flag.optional)
	},
	(flags) =>
		Effect.gen(function* () {
			const root = resolve(flags.workspace);
			const draftDir = yield* Config.option(Config.String('FUSELAGE_DRAFT_DIR'));
			yield* Layer.launch(
				ServerLive({
					workspace: root,
					artifact: Option.getOrElse(flags.artifact, () => join(root, '.norbital', 'bundle')),
					...(Option.isNone(flags.hostFile) ? {} : { hostFile: flags.hostFile.value }),
					host: flags.listen,
					port: flags.port,
					trustProxy: Option.isNone(flags.trustProxy) ? [] : yield* cidrs(flags.trustProxy.value),
					...(Option.isNone(flags.founder) ? {} : { founder: flags.founder.value }),
					...(Option.isNone(flags.seed) ? {} : { seed: flags.seed.value }),
					...(Option.isNone(draftDir) ? {} : { draftDir: draftDir.value })
				})
			);
		})
);
const PackageVersion = Schema.fromJsonString(Schema.Struct({ version: Schema.String }));
const readVersion = Effect.flatMap(FileSystem.FileSystem, (fs) =>
	fs.readFileString(fileURLToPath(new URL('../package.json', import.meta.url))).pipe(
		Effect.flatMap(Schema.decodeUnknownEffect(PackageVersion)),
		Effect.map(({ version }) => version)
	)
);
export const main = (argv: readonly string[]) =>
	readVersion.pipe(
		Effect.flatMap((version) => Command.runWith(command, { version })(argv)),
		Effect.as(0),
		Effect.catchTag('ServerError', (error) => Console.error(error.message).pipe(Effect.as(1))),
		Effect.catch((error) => Console.error(error).pipe(Effect.as(2)))
	);
// a `fuselage-server` bin is a symlink: compare the real path
if (
	process.argv[1] !== undefined &&
	realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
)
	NodeRuntime.runMain(
		main(process.argv.slice(2)).pipe(
			Effect.tap((code) =>
				Effect.sync(() => {
					process.exitCode = code;
				})
			),
			Effect.provide(NodeServices.layer)
		)
	);
