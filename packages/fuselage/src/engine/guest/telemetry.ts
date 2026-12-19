// An invocation's events: each written to the workspace's log as it happens, as its caller's or the work's it runs in.
import { Effect, Layer } from 'effect';
import { madeByCaller } from '../log.ts';
import { Logs } from '../ports.ts';
import { Telemetry } from '../services.ts';

export const TelemetryLive = Layer.effect(
	Telemetry,
	Effect.gen(function* () {
		const logs = yield* Logs;
		return {
			open: (invocation, caller) => ({
				emit: (severity, event, attributes) =>
					logs.write({ severity, event, attributes }).pipe(madeByCaller(caller, invocation))
			})
		};
	})
);
