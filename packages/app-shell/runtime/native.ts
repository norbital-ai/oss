import { Effect, Option, Schema } from 'effect';

export class ShellFailure extends Schema.TaggedError<ShellFailure>()('NorbitalShell.Failure', {
	code: Schema.optionalKey(Schema.String),
	message: Schema.String
}) {}
const NativeFailure = Schema.Struct({
	code: Schema.optionalKey(Schema.String),
	message: Schema.optionalKey(Schema.String)
});
export const native = <A>(work: () => Promise<A>) =>
	Effect.tryPromise({
		try: work,
		catch: (cause) => {
			const decoded = Schema.decodeUnknownOption(NativeFailure)(cause);
			return new ShellFailure({
				...(Option.isSome(decoded) && decoded.value.code !== undefined
					? { code: decoded.value.code }
					: {}),
				message:
					Option.isSome(decoded) &&
					decoded.value.message !== undefined &&
					decoded.value.message !== ''
						? decoded.value.message
						: 'The native app could not complete this operation.'
			});
		}
	});
