import { Effect, Option, Result, Schema } from 'effect';

const nonEmpty = (value: unknown): string | undefined =>
	typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

const storedLocale = (): string | undefined => {
	// Storage may be absent or denied in private/opaque contexts; fall back to document/navigator locale.
	const stored = Result.try({
		try: () =>
			typeof localStorage === 'undefined' ? null : localStorage.getItem('fuselage.locale'),
		catch: (cause) => ({ _tag: 'LocaleStorageFailed' as const, cause })
	});
	return Result.isSuccess(stored) ? nonEmpty(stored.success) : undefined;
};

/** Whether the active workspace or device locale is Chinese (`zh` or any `zh-*` subtag). */
export const isChinese = (): boolean => {
	const docLang =
		typeof document === 'undefined' ? undefined : nonEmpty(document.documentElement?.lang);
	const navLang = typeof navigator === 'undefined' ? undefined : nonEmpty(navigator.language);
	const locale = storedLocale() ?? docLang ?? navLang ?? '';
	return /^zh\b/i.test(locale);
};

export const localized = (en: string, zh: string): string => (isChinese() ? zh : en);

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
						: localized(
								'The native app could not complete this operation.',
								'原生应用无法完成此操作。'
							)
			});
		}
	});
