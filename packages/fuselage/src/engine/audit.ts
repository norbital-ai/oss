// Durable administrator audit is a host capability, separately stored from rollback history and runtime logs.
import { Context, Effect, Layer, PubSub, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import {
	type AuditEvent,
	AuditPage,
	AuditPendingPage,
	type AuditPendingQuery,
	type AuditPort,
	type AuditQuery,
	AuditRecord,
	Port
} from '@norbital-ai/host-api';
import { FuselageError } from '../protocol/errors.ts';

export type AuditShape = {
	readonly mode: AuditPort['mode'];
	readonly uuid: Effect.Effect<string, FuselageError>;
	readonly append: (
		events: readonly AuditEvent[]
	) => Effect.Effect<readonly string[] | void, FuselageError>;
	readonly query: (query: AuditQuery) => Effect.Effect<AuditPage, FuselageError>;
	readonly detail: (id: string) => Effect.Effect<AuditRecord | null, FuselageError>;
	readonly pending: (query: AuditPendingQuery) => Effect.Effect<AuditPendingPage, FuselageError>;
};
const recoverySources = new WeakMap<AuditShape, AuditPort>();
const recoveryBuses = new WeakMap<object, PubSub.PubSub<void>>();
/** Recovery's own appends do not turn an unresolved outcome into an immediate retry loop. */
export const AuditRecoveryActive = Context.Reference<boolean>('fuselage/AuditRecoveryActive', {
	defaultValue: () => false
});
export const auditChanges = Effect.fn('Audit.changes')(function* (audit: AuditShape) {
	const source = recoverySources.get(audit) ?? audit;
	let bus = recoveryBuses.get(source);
	if (bus === undefined) {
		const made = yield* PubSub.sliding<void>(1);
		bus = recoveryBuses.get(source) ?? made;
		recoveryBuses.set(source, bus);
	}
	return yield* PubSub.subscribe(bus);
});
export const requestAuditRecovery = Effect.fn('Audit.requestRecovery')(function* (
	audit: AuditShape
) {
	if (yield* AuditRecoveryActive) return;
	const bus = recoveryBuses.get(recoverySources.get(audit) ?? audit);
	if (bus !== undefined) yield* PubSub.publish(bus, undefined);
});
const unavailable = () =>
	Effect.fail(
		FuselageError.make('unavailable', 'facility', 'The host has no audit store configured.')
	);
export const Audit = Context.Reference<AuditShape>('fuselage/Audit', {
	defaultValue: () => ({
		mode: 'disabled',
		uuid: unavailable(),
		append: unavailable,
		query: unavailable,
		detail: unavailable,
		pending: unavailable
	})
});
const call = <A>(work: (signal: AbortSignal) => Promise<A>) =>
	Effect.tryPromise({
		try: work,
		catch: (error) => {
			const failure = Port.failure('audit')(error);
			if (failure._tag === 'FacilityFailure' && failure.kind === 'invalid')
				return FuselageError.make('invalid', 'facility', failure.message, error);
			return FuselageError.make(
				'unavailable',
				'facility',
				`The audit store failed: ${String(error)}`,
				error
			);
		}
	});
const answer = <A>(schema: Schema.Decoder<A>, value: unknown) =>
	Schema.decodeUnknownEffect(schema)(value).pipe(
		Effect.mapError((error) =>
			FuselageError.make(
				'bad_answer',
				'facility',
				`The audit store returned an invalid answer: ${error.message}`,
				error
			)
		)
	);
/** The facility as a value: a host hands it to a verb that may run outside the context that built it. */
export const audit_shape = (
	port: AuditPort
): Effect.Effect<AuditShape, never, SecureRandom.SecureRandom> =>
	Effect.gen(function* () {
		const disabled: AuditShape = {
			mode: 'disabled',
			uuid: unavailable(),
			append: unavailable,
			query: unavailable,
			detail: unavailable,
			pending: unavailable
		};
		const crypto = yield* SecureRandom.SecureRandom;
		if (port.mode === 'disabled') return disabled;
		const service: AuditShape = {
			mode: port.mode,
			uuid: crypto.uuidV7(),
			append: (events) => call((signal) => port.append(events, signal)),
			query: (query) =>
				call((signal) => port.query(query, signal)).pipe(
					Effect.flatMap((value) => answer(AuditPage, value))
				),
			detail: (id) =>
				call((signal) => port.detail(id, signal)).pipe(
					Effect.flatMap((value) => answer(Schema.NullOr(AuditRecord), value))
				),
			pending: (query) =>
				call((signal) => port.pending(query, signal)).pipe(
					Effect.flatMap((value) => answer(AuditPendingPage, value))
				)
		};
		recoverySources.set(service, port);
		return service;
	});
export const audit_from_abi = (
	port: AuditPort
): Layer.Layer<never, never, SecureRandom.SecureRandom> => Layer.effect(Audit, audit_shape(port));
