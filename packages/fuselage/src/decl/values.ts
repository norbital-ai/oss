// Value types and literal grammars. A row is JSON; `PlainDate` and `Instant` are branded ISO text made via parsing,
// and `Zone` is the closed union of IANA time zones. Arithmetic is Effect's `BigDecimal` and `DateTime`.
import {
	Instant,
	PlainDate,
	type Cursor,
	type Decimal,
	type Duration,
	type Offset
} from '@norbital-ai/store';
import { is_zone, ZONES, type IanaZone, type Zone, type ZoneValue } from './zones.ts';

export { Instant, PlainDate, is_zone, ZONES, type Decimal, type Duration, type IanaZone, type Offset, type Zone, type ZoneValue };
export declare const brand: unique symbol;

/** A `time` field's value: a validated time-of-day string. */
export type PlainTime = string & { readonly [brand]: 'PlainTime' };
/** A row id, branded by its model so an id of one model never passes for another's. */
export type Id<C extends string> = string & { readonly [brand]: C };
/** A typed reference to one record: its model and id. */
export type RecordRef<C extends string = string> = {
	[K in C]: { readonly model: K; readonly id: Id<K> };
}[C];
/** A wire row id: accepts a branded `Id<C>` or an unbranded string, while rejecting branded ids of any other model. */
export type WireId<C extends string = string> = string & { readonly [brand]?: C };
/** A wire polymorphic reference: model tag plus a `WireId` for that model. */
export type WireRecordRef<C extends string = string> = {
	[K in C]: { readonly model: K; readonly id: WireId<K> };
}[C];
/** A wire page cursor: accepts a branded `Cursor` or an opaque cursor string. */
export type WireCursor = Cursor | string;
/** A wire calendar date (`YYYY-MM-DD`): accepts `PlainDate` or an ISO date literal. */
export type WireDate = PlainDate | `${number}-${number}-${number}`;
/** A wire instant: accepts `Instant` or an ISO-8601 timestamp literal. */
export type WireInstant = Instant | `${number}-${number}-${number}T${string}`;
/** A wire time-of-day (`HH:MM` or `HH:MM:SS`): accepts `PlainTime` or a time literal. */
export type WireTime = PlainTime | `${number}:${number}`;
/** A wire decimal or money value: accepts exact decimal text (`'12.50'`) or a finite number. */
export type WireDecimal = Decimal | number;
/** A wire stored-file descriptor accepted by automation `file` inputs. */
export type WireFileObject = {
	readonly id: WireId<'sys_file'>;
	readonly name: string;
	readonly mime: string;
	readonly size?: number;
};
/** A wire stored-file input accepted by `act` writes: a file id, `{ id }`, or `FileRef`. */
export type WireFileInput = FileRef | WireId<'sys_file'> | { readonly id: WireId<'sys_file'> };

/** A `period` of dates: `from` and `to` inclusive; `to: null` is open-ended. */
export type DatePeriod = { readonly from: PlainDate; readonly to: PlainDate | null }; // inclusive
/** A `period` of instants: `start` inclusive, `end` exclusive; `end: null` is open-ended. */
export type InstantPeriod = { readonly start: Instant; readonly end: Instant | null }; // closed-open
/** A `point` field's value: latitude and longitude in degrees. */
export type { Point } from '@norbital-ai/host-api';
/** A `vector` field's value: its numbers. */
export type Vector = readonly number[];
/** A `file` field's value: a handle to a stored file (id, name, MIME type), never its bytes. */
export type FileRef = {
	readonly [brand]: 'FileRef';
	readonly id: Id<'sys_file'>;
	readonly name: string;
	readonly mime: string;
};

// ponytail: ISO 4217 is not enumerated; upper case keeps it apart from field names, the build checks the code list.
/** An ISO 4217 currency code (`SGD`, `USD`). */
export type CurrencyCode = Uppercase<string>;
/** An approval request's id (`PendingApproval.request_id`, `ApprovalHeld`). */
export type RequestId = string;
/** A MIME type or wildcard a `file` field accepts (`image/*`, `application/pdf`). */
export type MimePattern = `${string}/${string}`;

/** A byte size literal in KiB or MiB (`'512KiB'`, `'10MiB'`). */
export type Size = `${bigint}${'KiB' | 'MiB'}`;
/** A rate literal: a count per unit or per duration (`'60/min'`, `'5/10min'`). */
export type Rate = `${bigint}/${'s' | 'min' | 'h' | 'd' | Duration}`;

type Digit = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';
type NonZeroDigit = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';
type Hour24 =
	| '00' | '01' | '02' | '03' | '04' | '05' | '06' | '07' | '08' | '09'
	| '10' | '11' | '12' | '13' | '14' | '15' | '16' | '17' | '18' | '19'
	| '20' | '21' | '22' | '23';
type Ten0To5 = '0' | '1' | '2' | '3' | '4' | '5';
type IsPos999<S extends string> = S extends `${NonZeroDigit}${infer R1}`
	? R1 extends ''
		? true
		: R1 extends `${Digit}${infer R2}`
			? R2 extends ''
				? true
				: R2 extends Digit
					? true
					: false
			: false
	: false;
type IsMinute60<M extends string> = M extends `${Ten0To5}${infer D}` ? (D extends Digit ? true : false) : false;

/** A local time of day, `00:00` to `23:59` (validated at declaration/schedule sites via `CheckTimeOfDay`). */
export type TimeOfDay = `${string}:${string}`;
/** Type-level validator for `HH:MM` (O(1) union size). */
export type CheckTimeOfDay<S> = string extends S
	? TimeOfDay
	: S extends `${infer H}:${infer M}`
		? H extends Hour24
			? IsMinute60<M> extends true
				? S
				: `error: invalid minute '${M}' (expected 00..59)`
			: `error: invalid hour '${H}' (expected 00..23)`
		: `error: time must be HH:MM (00:00..23:59)`;
/** An offset from a date, in calendar units of the row's zone: `-60d`, `0d`, `1w`, `12mo`, `1y`. */
export type DateOffset = `${bigint}${'d' | 'w' | 'mo' | 'y'}`;
/** An offset from an instant, in absolute units: `30min`, `-2h`, `1d`. */
export type InstantOffset = `${bigint}${'s' | 'min' | 'h' | 'd'}`;
/** A recurrence's period: 1 to 999 calendar units, never zero or negative. */
export type Period = `${bigint}${'d' | 'w' | 'mo' | 'y'}`;
/** Type-level validator for `Period` (1..999 d|w|mo|y, never 0 or negative). */
export type CheckPeriod<S> = string extends S
	? Period
	: S extends `${infer N}${'mo' | 'd' | 'w' | 'y'}`
		? IsPos999<N> extends true
			? S
			: `error: period '${S}' must be 1..999 d|w|mo|y`
		: `error: period must be 1..999 d|w|mo|y`;
/** How late an instant may run so nearby instants share one wake: 1 to 999 seconds, minutes or hours, never zero. */
export type Grain = `${bigint}${'s' | 'min' | 'h'}`;
/** Type-level validator for `Grain` (1..999 s|min|h, never 0 or negative). */
export type CheckGrain<S> = string extends S
	? Grain
	: S extends `${infer N}${'min' | 's' | 'h'}`
		? IsPos999<N> extends true
			? S
			: `error: grain '${S}' must be 1..999 s|min|h`
		: `error: grain must be 1..999 s|min|h`;
/** A local day and time in a zone, resolved via Postgres `AT TIME ZONE` (DST gap moves to first instant after). */
export type LocalTime<T extends string = TimeOfDay> = {
	readonly day: PlainDate;
	readonly time?: CheckTimeOfDay<T>;
	readonly zone?: Zone;
};

export type { Json } from '@norbital-ai/store';
export type NonEmpty<T> = readonly [T, ...T[]];
