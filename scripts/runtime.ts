import * as BunServices from '@effect/platform-bun/BunServices';
import { ConfigProvider, Context, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
export const ProcessEnvironment = Context.Service<Readonly<Record<string, string | undefined>>>(
	'oss/scripts/ProcessEnvironment'
);
/** The script's single Node/config boundary; children receive their environment explicitly. */
export const ScriptLive = Layer.mergeAll(
	BunServices.layer,
	FetchHttpClient.layer,
	ConfigProvider.layer(ConfigProvider.fromEnv()),
	Layer.succeed(ProcessEnvironment, { ...process.env })
);
