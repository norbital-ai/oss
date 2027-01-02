<!--
@component
Events on a day, week, month or horizontal resource timeline grid: timed boxes, all-day bars, month pills; dragging creates, moves and resizes. Supports callback-driven `events` or model-bound `of` mode with automatic Fuselage queries, grants, locks, an edit dialog, and Undo toasts. In a narrow container the month is a grid of days with a dot per event over the chosen day's events in full, the week is a strip of days over the chosen day, and the timeline is a list per resource. Under touch a finger scrolls: a tap opens an event or creates in a slot.
-->
<script lang="ts" module>
	import type { Json, UiContext } from '../client/contract.js';
	import type { Snippet } from 'svelte';
	import type {
		CalendarEvent,
		CalendarResource,
		CalendarView,
		CreateSlot,
		EventRenderContext
	} from './calendar.js';
	import type { ActionGrant } from '../kinds/context.js';

	type EventCalendarSharedProps = {
		/** The page context (`ctx`), passed whole. */
		readonly ctx: UiContext;
		/** The initial view. Default `'week'`; the viewer's switch fires `on_view_change`. */
		readonly view?: CalendarView;
		/** The views the switcher offers (hidden when only one). Default day, week and month. */
		readonly views?: readonly CalendarView[];
		/** The day shown first, as the `Date` reads (`new Date(2026, 6, 1)`), else the workspace's today; navigation moves away from it until it changes. */
		readonly date?: Date;
		/** The time grid's first hour. Default 0. */
		readonly start_hour?: number;
		/** The time grid's end hour (exclusive). Default 24. */
		readonly end_hour?: number;
		/** Pixels per hour on the time grid. */
		readonly hour_height?: number;
		/** Drags snap to this many minutes. Default 15. */
		readonly snap_minutes?: number;
		/** The narrowest a week column gets before the grid scrolls sideways. */
		readonly col_width?: number;
		/** No creating, moving or resizing; clicks still open events. Default false. */
		readonly readonly?: boolean;
		/** Optional policy write grant (`'denied'` / `'unsupported'` renders the calendar read-only with a toolbar lock indicator and blocks create/move). */
		readonly grant?: ActionGrant;
		/** Horizontal swimlanes for the `'timeline'` (Gantt) view; inferred from event `resource` ids when omitted. */
		readonly resources?: readonly CalendarResource[];
		/** The viewer switched views. */
		on_view_change?(view: CalendarView): void;
		/** The viewer navigated (previous, next, today, or a day picked in the narrow layouts) to the day `date` reads. */
		on_date_change?(date: Date): void;
		/** An event was clicked or tapped. */
		on_event_click?(event: CalendarEvent): void;
		/** A drag (or tap, under touch) on empty grid selected this slot, as the workspace's clock reads it. */
		on_event_create?(slot: CreateSlot): void;
		/** An event was moved or resized to `start`–`end`; the calendar does not write it. */
		on_event_move?(event: CalendarEvent, start: Date, end: Date): void;
		/** An event's body in place of its title (and time, on a box). */
		readonly event_content?: Snippet<[CalendarEvent, EventRenderContext]>;
		/** Connection or other calendar actions beside the displayed date. */
		readonly actions?: Snippet;
	};
	/** Callback-backed props for `EventCalendar`. */
	export type EventCalendarCallbackProps = EventCalendarSharedProps & {
		/** Absent in callback mode; omit to pass `events` directly. */
		readonly of?: undefined;
		/** The events shown; after a create or move, pass the updated list back. */
		readonly events: readonly CalendarEvent[];
	};
	/** Model-bound props for `EventCalendar`, wired directly to Fuselage queries, grants, locks, an edit dialog, and Undo toasts. */
	export type EventCalendarModelProps = EventCalendarSharedProps & {
		/** Model name whose records populate the calendar. */
		readonly of: string;
		/** Start date or instant field name on `of`. */
		readonly start: string;
		/** End date or instant field name on `of`. */
		readonly end: string;
		/** Optional title field name on `of`; defaults to the model's record label. */
		readonly title?: string;
		/** Optional resource field or relation name on `of` for `'timeline'` swimlanes. */
		readonly resource?: string;
		/** Optional boolean field name on `of` marking all-day events. */
		readonly all_day?: string;
		/** Optional additional `where` filter applied to records of `of`. */
		readonly where?: Json;
		/** Optional initial anchor date (`YYYY-MM-DD` or ISO instant) used when `date` is omitted. */
		readonly initial_date?: string;
		/** Absent in model-bound mode; events are read from `of`. */
		readonly events?: undefined;
	};
	/**
	 * Events on a day, week, month or resource timeline grid (callback mode or model-bound `of` mode).
	 * Timed events are boxes placed by the workspace's clock (overlaps share the column in lanes); all-day and multi-day
	 * events are bars above the grid; a month cell shows three pills and "+N more".
	 */
	export type EventCalendarProps = EventCalendarCallbackProps | EventCalendarModelProps;
</script>

<script lang="ts">
	import Icon from '../primitives/icon/iconify.svelte';
	import {
		fromDate,
		isSameDay,
		parseDate,
		parseDateTime,
		toCalendarDate,
		toCalendarDateTime,
		type CalendarDate,
		type CalendarDateTime,
		type DateValue
	} from '@internationalized/date';
	import { Effect, Result } from 'effect';
	import { MediaQuery } from 'svelte/reactivity';
	import { onMount } from 'svelte';
	import { actOutcome, notify, outcomeText } from '../actions/outcome.js';
	import { approvalOf, frozen, lockText } from '../approval/row.js';
	import {
		bind_drag,
		create_radio_group,
		register_shortcut_scope,
		virtual_list,
		watch
	} from '../behaviors/index.js';
	import { optional_fuselage_of } from '../client/context.js';
	import { fork } from '../effect/index.js';
	import { and } from '../filter/scope.js';
	import { zoneOf } from '../kinds/context.js';
	import DateInput, { dateText, dateValue } from '../kinds/date-input.svelte';
	import type { Kind, Value } from '../kinds/kind.js';
	import { recordText } from '../kinds/record-text.js';
	import type { Row, Values } from '../model/types.js';
	import { Button } from '../primitives/button/index.js';
	import Combobox from '../primitives/combobox/combobox.svelte';
	import * as Dialog from '../primitives/dialog/index.js';
	import PortalConfig from '../primitives/portal-config.svelte';
	import TabStrip from '../primitives/tabs/tab-strip.svelte';
	import { cn, ui_text } from '../primitives/utils.js';
	import { page_of, request_json } from '../read/request.js';
	import { mapped, queryState } from '../read/state.js';
	import { matchesLock } from '../record/lock.js';
	import { open_record } from '../record/navigation.js';
	import { listRequest, refOf, unref } from '../relations/select.js';
	import { toast } from '../toast/toast.svelte.js';
	import {
		clock,
		isTimed,
		isWeekend,
		lanes,
		localDate,
		localTime,
		monthGrid,
		onDay,
		place,
		step,
		viewRange,
		viewStart,
		zoneTime,
		type PlacedEvent
	} from './calendar.js';

	let props: EventCalendarProps = $props();

	const modelProps = $derived(props.of !== undefined ? props : null);
	const callbackProps = $derived(props.of === undefined ? props : null);

	const ctx = $derived(props.ctx);
	const views = $derived<readonly CalendarView[]>(props.views ?? ['day', 'week', 'month']);
	const start_hour = $derived(props.start_hour ?? 0);
	const end_hour = $derived(props.end_hour ?? 24);
	const hour_height = $derived(props.hour_height ?? 56);
	const snap_minutes = $derived(props.snap_minutes ?? 15);
	const col_width = $derived(props.col_width ?? 110);
	const rawReadonly = $derived(props.readonly ?? false);
	const event_content = $derived(props.event_content);
	const actions = $derived(props.actions);

	const fuselage = $derived(modelProps !== null ? optional_fuselage_of(ctx) : undefined);
	const catalog = $derived(ctx.ui.kinds.catalog ?? {});
	const exposure = $derived(modelProps !== null ? catalog[modelProps.of] : undefined);
	const startKind = $derived(modelProps !== null ? exposure?.fields[modelProps.start] : undefined);
	const endKind = $derived(modelProps !== null ? exposure?.fields[modelProps.end] : undefined);
	const isDateOnly = $derived(
		modelProps !== null &&
			startKind?.kind === 'date' &&
			(endKind === undefined || endKind.kind === 'date')
	);
	const titleField = $derived(modelProps?.title ?? exposure?.label[0]);
	const resourceField = $derived(modelProps?.resource);
	const allDayField = $derived(modelProps?.all_day);

	const updateGrant = $derived.by((): ActionGrant | undefined => {
		if (props.grant !== undefined) return props.grant;
		if (modelProps === null) return undefined;
		if (exposure === undefined) return 'unsupported';
		return exposure.grants?.update ?? (exposure.update !== undefined ? 'allow' : 'unsupported');
	});
	const createGrant = $derived.by((): ActionGrant | undefined => {
		if (props.grant !== undefined) return props.grant;
		if (modelProps === null) return undefined;
		if (exposure === undefined) return 'unsupported';
		return exposure.grants?.create ?? (exposure.create !== undefined ? 'allow' : 'unsupported');
	});
	function canWriteField(field: string | undefined, mode: 'create' | 'edit'): boolean {
		if (modelProps === null || field === undefined || exposure === undefined) return false;
		if (exposure.readonly_fields?.[field] !== undefined) return false;
		if (mode === 'create') {
			return (
				(createGrant === 'allow' || createGrant === 'conditional') &&
				(exposure.create === undefined || exposure.create.columns.includes(field))
			);
		}
		return (
			(updateGrant === 'allow' || updateGrant === 'conditional') &&
			(exposure.update === undefined || exposure.update.columns.includes(field))
		);
	}
	const canMoveEvents = $derived(
		!rawReadonly &&
			(modelProps === null
				? props.grant !== 'denied' && props.grant !== 'unsupported'
				: canWriteField(modelProps.start, 'edit') && canWriteField(modelProps.end, 'edit'))
	);
	const canCreateSlots = $derived(
		!rawReadonly &&
			(modelProps === null
				? props.grant !== 'denied' && props.grant !== 'unsupported'
				: canWriteField(modelProps.start, 'create') && canWriteField(modelProps.end, 'create'))
	);
	const readonly = $derived(rawReadonly || (!canMoveEvents && !canCreateSlots));

	const locale = $derived(ctx.ui.kinds.locale);
	const zone = $derived(zoneOf(ctx));
	const t = ui_text();
	let pickedView = $state<CalendarView | null>(null);
	watch(
		() => props.view,
		() => {
			pickedView = null;
		}
	);
	const shown = $derived<CalendarView>(pickedView ?? props.view ?? 'week');

	let navigatedAt = $state<CalendarDate | null>(null);
	watch(
		() => [props.date, modelProps?.initial_date] as const,
		() => {
			navigatedAt = null;
		}
	);
	const baseDate = $derived.by(() => {
		if (props.date !== undefined) return toCalendarDate(localTime(props.date));
		const initial = modelProps?.initial_date;
		return toCalendarDate(
			dateValue(initial?.includes('T') ? 'instant' : 'date', initial, zone) ??
				zoneTime(new Date(), zone)
		);
	});
	const at = $derived(navigatedAt ?? baseDate);
	let instant = $state(new Date());
	const now = $derived(zoneTime(instant, zone));
	onMount(() => {
		const timer = setInterval(() => (instant = new Date()), 60_000);
		return () => clearInterval(timer);
	});
	/** A grid day as `locale` writes it. */
	const dayText = (d: CalendarDate, options: Intl.DateTimeFormatOptions) =>
		d.toDate('UTC').toLocaleDateString(locale, { ...options, timeZone: 'UTC' });

	// ── Model-bound read & projection ──
	const visibleRange = $derived(viewRange(shown, at));
	const shownFields = $derived.by((): readonly string[] => {
		if (modelProps === null) return [];
		return [
			...new Set(
				[
					modelProps.start,
					modelProps.end,
					modelProps.title,
					modelProps.resource,
					modelProps.all_day,
					...(exposure?.label ?? [])
				].filter((f): f is string => f !== undefined)
			)
		];
	});
	const modelQuery = $derived.by(() => {
		if (modelProps === null || fuselage === undefined) return null;
		const rangeWhere: Json = isDateOnly
			? {
					[modelProps.start]: { lt: visibleRange.end.toString() },
					[modelProps.end]: { gte: visibleRange.start.toString() }
				}
			: {
					[modelProps.start]: { lt: visibleRange.end.toDate(zone).toISOString() },
					[modelProps.end]: { gt: visibleRange.start.toDate(zone).toISOString() }
				};
		const combined = and(modelProps.where, rangeWhere);
		return queryState(
			mapped(
				fuselage.model_query(
					modelProps.of,
					request_json(
						listRequest(
							catalog,
							modelProps.of,
							{
								...(combined === undefined ? {} : { where: combined }),
								limit: 500
							},
							shownFields
						)
					),
					'list'
				),
				(answer) => page_of(answer, modelProps.of)
			)
		);
	});

	type ProjectedRow = {
		readonly source: Row;
		readonly row: Values;
		readonly startRaw: Value;
		readonly endRaw: Value;
		readonly resourceRaw: Value;
	};
	const projectedModel = $derived.by(
		(): {
			readonly events: readonly CalendarEvent[];
			readonly resources: readonly CalendarResource[];
			readonly rowsById: ReadonlyMap<string, ProjectedRow>;
		} => {
			if (modelProps === null || modelQuery === null || modelQuery.kind !== 'ready') {
				return { events: [], resources: [], rowsById: new Map() };
			}
			const outEvents: CalendarEvent[] = [];
			const seenResources = new Map<string, CalendarResource>();
			const rowsById = new Map<string, ProjectedRow>();
			for (const source of modelQuery.value.rows) {
				const row = unref(catalog, modelProps.of, shownFields, [source])[0] ?? source;
				const startRaw = row[modelProps.start] ?? null;
				const endRaw = row[modelProps.end] ?? null;
				if (typeof startRaw !== 'string' || typeof endRaw !== 'string') continue;
				const startAt = dateValue(storedAs(startKind), startRaw, zone);
				const endAt = dateValue(storedAs(endKind), endRaw, zone);
				if (startAt === undefined || endAt === undefined) continue;

				const rawTitle = modelProps.title !== undefined ? row[modelProps.title] : undefined;
				const explicitTitle = typeof rawTitle === 'string' ? rawTitle : '';
				const evTitle = explicitTitle || recordText(exposure, row) || source.id;

				const resRaw = resourceField !== undefined ? (row[resourceField] ?? null) : null;
				const resId = typeof resRaw === 'string' && resRaw !== '' ? resRaw : undefined;
				if (resId !== undefined && !seenResources.has(resId)) {
					const resLabel =
						resourceField !== undefined ? (refOf(row, resourceField)?.text ?? resId) : resId;
					seenResources.set(resId, { id: resId, label: resLabel });
				}

				let editable = canMoveEvents;
				let lockedReason: string | undefined = editable
					? undefined
					: updateGrant === 'denied'
						? t('calendarNoEditPermission')
						: t('readOnly');
				if (editable && exposure?.locks !== undefined) {
					for (const lock of exposure.locks) {
						if (
							matchesLock(source, lock.where) &&
							(!(lock.except?.includes(modelProps.start) ?? false) ||
								!(lock.except?.includes(modelProps.end) ?? false))
						) {
							editable = false;
							lockedReason = t('calendarLockedRecord');
							break;
						}
					}
				}
				if (editable && frozen(source)) {
					editable = false;
					lockedReason =
						fuselage !== undefined
							? lockText(fuselage, approvalOf(source))
							: t('calendarHeldForApproval');
				}

				const allDay = allDayField !== undefined ? row[allDayField] === true : isDateOnly;
				const edge = (v: DateValue) => (allDay ? localDate(v) : v.toDate(zone));
				rowsById.set(source.id, { source, row, startRaw, endRaw, resourceRaw: resRaw });
				outEvents.push({
					id: source.id,
					start: edge(startAt),
					end: edge(endAt),
					title: evTitle,
					...(resId === undefined ? {} : { resource: resId }),
					...(allDay ? { all_day: true } : {}),
					editable,
					...(lockedReason === undefined ? {} : { locked_reason: lockedReason })
				});
			}
			return { events: outEvents, resources: [...seenResources.values()], rowsById };
		}
	);

	const events = $derived<readonly CalendarEvent[]>(
		callbackProps !== null ? callbackProps.events : projectedModel.events
	);
	const placed = $derived(events.map((event) => place(event, zone)));
	const timelineResources = $derived.by((): readonly CalendarResource[] => {
		if (props.resources !== undefined && props.resources.length > 0) return props.resources;
		if (modelProps !== null && projectedModel.resources.length > 0) return projectedModel.resources;
		const seen = new Map<string, CalendarResource>();
		for (const e of events) {
			const id = e.resource ?? 'unassigned';
			if (!seen.has(id)) {
				seen.set(id, { id, label: e.resource ?? t('calendarUnassigned') });
			}
		}
		return [...seen.values()];
	});

	// ── Model-bound write helpers & inline quick-edit dialog ──
	type EventDialogState =
		| { readonly _tag: 'closed' }
		| {
				readonly _tag: 'edit';
				readonly id: string;
				readonly title: string;
				readonly start: string;
				readonly end: string;
				readonly resource: string;
				readonly editable: boolean;
				readonly locked_reason: string | null;
				readonly phase: 'idle' | 'saving';
				readonly error: string | null;
		  }
		| {
				readonly _tag: 'create';
				readonly title: string;
				readonly start: string;
				readonly end: string;
				readonly resource: string;
				readonly phase: 'idle' | 'saving';
				readonly error: string | null;
		  };

	let eventDialog = $state<EventDialogState>({ _tag: 'closed' });
	let dialogHost = $state<HTMLElement | null>(null);
	let timelineResourceFilter = $state<string | null>(null);

	function targetOfRow(row: Row): { readonly id: string; readonly revision?: number } {
		const rev = row['revision'];
		return { id: row.id, ...(typeof rev === 'number' ? { revision: rev } : {}) };
	}
	function storedAs(kind: Kind | undefined): 'date' | 'instant' {
		return kind?.kind === 'date' ? 'date' : 'instant';
	}
	function inputText(time: CalendarDateTime): string {
		return time.toString().slice(0, isDateOnly ? 10 : 16);
	}
	function inputValue(text: string): DateValue | undefined {
		return Result.getOrElse(
			Result.try(() => (isDateOnly ? parseDate(text) : parseDateTime(text))),
			() => undefined
		);
	}
	function dialogDateForInput(text: string): string | null {
		if (text.trim() === '') return null;
		const parsed = inputValue(text);
		if (parsed === undefined) return null;
		return dateText(isDateOnly ? 'date' : 'instant', parsed, zone);
	}
	function inputDateToDialog(next: string | null): string {
		if (next === null || next === '') return '';
		const parsed = dateValue(isDateOnly ? 'date' : 'instant', next, zone);
		if (parsed === undefined) return '';
		return isDateOnly ? parsed.toString().slice(0, 10) : inputText(toCalendarDateTime(parsed));
	}

	function revertEventMove(
		ofModel: string,
		id: string,
		revision: number | undefined,
		prevSet: Readonly<Record<string, Value>>
	) {
		if (fuselage === undefined) return;
		fork(
			actOutcome(
				fuselage.act({
					[`${ofModel}.update`]: [
						{ target: { id, ...(revision === undefined ? {} : { revision }) }, set: prevSet }
					]
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (outcome.kind === 'committed') toast.success(t('calendarRevertedMove'));
						else notify(fuselage, outcome);
					})
				)
			),
			(err) => toast.error(fuselage.t(err.message))
		);
	}

	function handleEventMove(event: CalendarEvent, start: Date, end: Date) {
		if (props.on_event_move !== undefined) {
			props.on_event_move(event, start, end);
			return;
		}
		if (modelProps === null || fuselage === undefined) return;
		const id = String(event.id);
		const entry = projectedModel.rowsById.get(id);
		if (entry === undefined) return;
		const ofModel = modelProps.of;
		const prevSet: Readonly<Record<string, Value>> = {
			[modelProps.start]: entry.startRaw,
			[modelProps.end]: entry.endRaw
		};
		const nextSet: Readonly<Record<string, Value>> = {
			[modelProps.start]: dateText(storedAs(startKind), fromDate(start, zone), zone),
			[modelProps.end]: dateText(storedAs(endKind), fromDate(end, zone), zone)
		};
		fork(
			actOutcome(
				fuselage.act({
					[`${ofModel}.update`]: [{ target: targetOfRow(entry.source), set: nextSet }]
				})
			).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						if (outcome.kind === 'committed') {
							const nextRev =
								outcome.records.find((r) => r.id === id)?.revision ??
								(typeof entry.source['revision'] === 'number'
									? entry.source['revision'] + 1
									: undefined);
							toast.success(t('calendarEventUpdated'), {
								duration: 5000,
								action: {
									label: t('undo'),
									on_click: () => revertEventMove(ofModel, id, nextRev, prevSet)
								}
							});
						} else {
							notify(fuselage, outcome);
						}
					})
				)
			),
			(err) => toast.error(fuselage.t(err.message))
		);
	}

	function handleEventClick({ event: e, start, end }: PlacedEvent) {
		if (props.on_event_click !== undefined) {
			props.on_event_click(e);
			return;
		}
		if (modelProps === null) return;
		eventDialog = {
			_tag: 'edit',
			id: String(e.id),
			title: e.title,
			start: inputText(start),
			end: inputText(end),
			resource: e.resource ?? '',
			editable: !readonly && e.editable !== false,
			locked_reason: e.locked_reason ?? null,
			phase: 'idle',
			error: null
		};
	}

	function handleSlotCreate(slot: CreateSlot) {
		if (props.on_event_create !== undefined) {
			props.on_event_create(slot);
			return;
		}
		if (modelProps === null || !canCreateSlots) return;
		eventDialog = {
			_tag: 'create',
			title: '',
			start: inputText(zoneTime(slot.start, zone)),
			end: inputText(zoneTime(slot.end, zone)),
			resource: '',
			phase: 'idle',
			error: null
		};
	}

	function submitEventDialog() {
		if (modelProps === null || fuselage === undefined || eventDialog._tag === 'closed') return;
		if (eventDialog.phase === 'saving') return;
		const parsedStart = inputValue(eventDialog.start);
		const parsedEnd = inputValue(eventDialog.end);
		if (parsedStart === undefined || parsedEnd === undefined) {
			eventDialog = { ...eventDialog, error: t('calendarInvalidTimes') };
			return;
		}
		const order = parsedEnd.compare(parsedStart);
		if (isDateOnly ? order < 0 : order <= 0) {
			eventDialog = { ...eventDialog, error: t('calendarEndAfterStart') };
			return;
		}
		const ofModel = modelProps.of;
		const startWire = dateText(storedAs(startKind), parsedStart, zone);
		const endWire = dateText(storedAs(endKind), parsedEnd, zone);
		const draft = eventDialog;

		if (draft._tag === 'edit') {
			if (!draft.editable) return;
			const entry = projectedModel.rowsById.get(draft.id);
			if (entry === undefined) return;
			const set: Record<string, Value> = {
				[modelProps.start]: startWire,
				[modelProps.end]: endWire
			};
			if (titleField !== undefined && canWriteField(titleField, 'edit')) {
				set[titleField] = draft.title.trim();
			}
			if (resourceField !== undefined && canWriteField(resourceField, 'edit')) {
				set[resourceField] = draft.resource.trim() || null;
			}
			eventDialog = { ...draft, phase: 'saving', error: null };
			fork(
				actOutcome(
					fuselage.act({
						[`${ofModel}.update`]: [{ target: targetOfRow(entry.source), set }]
					})
				).pipe(
					Effect.tap((outcome) =>
						Effect.sync(() => {
							notify(fuselage, outcome);
							if (outcome.kind === 'committed' || outcome.kind === 'pending_approval') {
								eventDialog = { _tag: 'closed' };
							} else if (eventDialog._tag === 'edit') {
								eventDialog = {
									...eventDialog,
									phase: 'idle',
									error: outcomeText(fuselage, outcome)
								};
							}
						})
					)
				),
				(err) => {
					const message = fuselage.t(err.message);
					toast.error(message);
					if (eventDialog._tag === 'edit') {
						eventDialog = { ...eventDialog, phase: 'idle', error: message };
					}
				}
			);
			return;
		}

		// create mode
		if (!canCreateSlots) return;
		const record: Record<string, Value> = {
			[modelProps.start]: startWire,
			[modelProps.end]: endWire
		};
		if (titleField !== undefined && canWriteField(titleField, 'create')) {
			record[titleField] = draft.title.trim() || t('calendarUntitled');
		}
		if (
			resourceField !== undefined &&
			draft.resource.trim() !== '' &&
			canWriteField(resourceField, 'create')
		) {
			record[resourceField] = draft.resource.trim();
		}
		eventDialog = { ...draft, phase: 'saving', error: null };
		fork(
			actOutcome(fuselage.act({ [`${ofModel}.create`]: [record] })).pipe(
				Effect.tap((outcome) =>
					Effect.sync(() => {
						notify(fuselage, outcome);
						if (outcome.kind === 'committed' || outcome.kind === 'pending_approval') {
							eventDialog = { _tag: 'closed' };
						} else if (eventDialog._tag === 'create') {
							eventDialog = {
								...eventDialog,
								phase: 'idle',
								error: outcomeText(fuselage, outcome)
							};
						}
					})
				)
			),
			(err) => {
				const message = fuselage.t(err.message);
				toast.error(message);
				if (eventDialog._tag === 'create') {
					eventDialog = { ...eventDialog, phase: 'idle', error: message };
				}
			}
		);
	}

	register_shortcut_scope(
		'event-calendar',
		() => t('calendarShortcuts'),
		() => [
			{ keys: 'Enter', label: t('calendarKeyOpen') },
			{ keys: 'Escape', label: t('calendarKeyClose') }
		]
	);

	// the calendar reflows by its own width, not the screen's: a narrow pane is a phone to it
	let width = $state(Number.POSITIVE_INFINITY);
	const compact = $derived(width < 640);
	/** A finger scrolls the time grid: a drag there can neither create nor move. */
	const touch = new MediaQuery('pointer: coarse');
	const week_start = $derived(viewStart('week', at));
	const week = $derived(Array.from({ length: 7 }, (_, i) => week_start.add({ days: i })));
	/** The narrow week: a strip of the week's days over one day's grid. */
	const strip = $derived(compact && shown === 'week');
	const first = $derived(viewStart(strip ? 'day' : shown, at));
	const days = $derived(shown === 'day' || strip ? [first] : week);
	const agendaEvents = $derived(onDay(placed, at));
	const agendaWin = virtual_list({
		count: () => agendaEvents.length,
		key: (i) => String(agendaEvents[i]?.event.id ?? i),
		estimate: 48,
		gap: 0,
		threshold: 30,
		overscan: 6
	});
	const n = $derived(days.length);
	const height = $derived((end_hour - start_hour) * hour_height);
	let scroller = $state<HTMLElement | null>(null);
	const daySpanKey = $derived(`${first.toString()}:${n}`);
	watch(
		[() => scroller, () => shown, () => daySpanKey, () => start_hour, () => hour_height],
		([element, view, _span, start, scale]) => {
			if (element === null || view === 'month') return;
			const current = zoneTime(new Date(), zone);
			const hour = days.some((day) => isSameDay(day, current)) ? Math.max(0, current.hour - 1) : 8;
			element.scrollTop = Math.max(0, (hour - start) * scale);
		}
	);
	const title = $derived.by(() => {
		const year = at.year !== now.year ? 'numeric' : undefined;
		if (shown === 'month') return dayText(at, { month: 'long', year: 'numeric' });
		if (shown === 'day')
			return dayText(at, {
				weekday: 'long',
				month: 'long',
				day: 'numeric',
				year
			});
		return `${dayText(week_start, { month: 'short', day: 'numeric' })} – ${dayText(week_start.add({ days: 6 }), { month: 'short', day: 'numeric', year })}`;
	});
	const go = (d: CalendarDate) => {
		navigatedAt = d;
		props.on_date_change?.(localDate(d));
	};
	const pick = (v: CalendarView) => {
		pickedView = v;
		props.on_view_change?.(v);
	};

	// ── time grid ──
	const px = (time: CalendarDateTime) => (time.hour + time.minute / 60 - start_hour) * hour_height;
	const columns = $derived(
		days.map((day) => {
			const timed = placed.filter((p) => isTimed(p) && isSameDay(p.start, day));
			return { day, events: timed, lanes: lanes(timed.map((p) => p.event)) };
		})
	);
	/** All-day and multi-day bars over the shown days, stacked in rows. */
	const bars = $derived.by(() => {
		const last = first.add({ days: n });
		const rows: number[] = [];
		return placed
			.filter((p) => !isTimed(p) && p.start.compare(last) < 0 && p.end.compare(first) > 0)
			.sort((a, b) => a.start.compare(b.start))
			.map((p) => {
				const from = Math.max(
					0,
					days.findIndex((d) => d.compare(p.start) >= 0)
				);
				const to = days.filter((d) => d.compare(p.end) <= 0).length - 1;
				let row = rows.findIndex((free) => free <= from);
				if (row === -1) row = rows.length;
				rows[row] = to + 1;
				return { p, from, span: Math.max(1, to - from + 1), row };
			});
	});
	const barRows = $derived(Math.min(6, Math.max(0, ...bars.map((b) => b.row + 1))));
	const barStep = $derived(touch.current ? 34 : 22);

	type DragAction = { mode: 'create' } | { mode: 'move' | 'resize'; placed: PlacedEvent };
	type Drag = DragAction & {
		col: number;
		y0: number;
		y: number;
		top: number;
		h: number;
	};
	let drag = $state<Drag | null>(null);
	let grid = $state<HTMLElement | null>(null);
	let suppressClick = false;
	const snap = (y: number) =>
		Math.round(y / ((hour_height * snap_minutes) / 60)) * ((hour_height * snap_minutes) / 60);
	const toDate = (day: CalendarDate, y: number) =>
		toCalendarDateTime(day)
			.add({ minutes: start_hour * 60 + Math.round((snap(y) / hour_height) * 60) })
			.toDate(zone);
	const point = (e: MouseEvent, element: HTMLElement) => {
		const r = element.getBoundingClientRect();
		return {
			col: Math.min(n - 1, Math.max(0, Math.floor((e.clientX - r.left) / (r.width / n)))),
			y: Math.min(height, Math.max(0, e.clientY - r.top))
		};
	};
	function dragGesture(action: DragAction) {
		const moved = action.mode === 'create' ? undefined : action.placed;
		return bind_drag({
			threshold: 4,
			stop_propagation: true,
			disabled: () =>
				touch.current ||
				(action.mode === 'create'
					? !canCreateSlots
					: !canMoveEvents || moved?.event.editable === false),
			on_start: (down) => {
				const element = grid;
				if (element === null) return false;
				const p = point(down, element);
				const col =
					moved === undefined ? p.col : days.findIndex((day) => isSameDay(day, moved.start));
				const day = days[col];
				if (day === undefined) return false;
				const top = moved === undefined ? snap(p.y) : px(moved.start);
				drag = {
					...action,
					col,
					y0: p.y,
					y: p.y,
					top,
					h: moved === undefined ? 0 : px(moved.end) - top
				};
				return true;
			},
			on_move: ({ event: m }) => {
				const element = grid;
				if (drag === null || element === null) return;
				const q = point(m, element);
				drag = {
					...drag,
					y: q.y,
					col: drag.mode === 'move' && n > 1 ? q.col : drag.col
				};
			},
			on_end: (_endEvent, canceled) => {
				const d = drag;
				drag = null;
				if (d === null) return;
				suppressClick = true;
				queueMicrotask(() => {
					suppressClick = false;
				});
				if (canceled) return;
				const day = days[d.col];
				if (day === undefined) return;
				const r = rect(d);
				const start = toDate(day, r.top),
					end = toDate(day, r.top + r.h);
				if (end <= start) return;
				if (d.mode === 'create') handleSlotCreate({ start, end });
				else handleEventMove(d.placed.event, start, end);
			}
		});
	}
	/** Under touch a tap on an empty slot creates an hour there. */
	function tapSlot(e: MouseEvent & { currentTarget: EventTarget & HTMLElement }) {
		const element = grid;
		if (!touch.current || !canCreateSlots || e.target !== e.currentTarget || element === null)
			return;
		const { col, y } = point(e, element);
		const day = days[col];
		if (day === undefined) return;
		handleSlotCreate({ start: toDate(day, y), end: toDate(day, y + hour_height) });
	}
	/** The drop preview: where the box would land. */
	function rect(d: Drag): { top: number; h: number } {
		const dy = d.y - d.y0;
		if (d.mode === 'create')
			return {
				top: snap(Math.min(d.y0, d.y)),
				h: Math.max(snap(Math.abs(dy)), (hour_height * snap_minutes) / 60)
			};
		if (d.mode === 'move') return { top: snap(d.top + dy), h: d.h };
		return { top: d.top, h: Math.max((hour_height * snap_minutes) / 60, snap(d.h + dy)) };
	}
	const preview = $derived(
		drag !== null &&
			(drag.mode === 'create'
				? canCreateSlots
				: canMoveEvents && drag.placed.event.editable !== false)
			? rect(drag)
			: null
	);

	// ── month ──
	const cells = $derived(monthGrid(at));
	// Single-pass index of events onto the visible month cells (avoids 42× O(E) scans per render).
	const monthEvents = $derived.by(() => {
		const byDay = new Map<string, PlacedEvent[]>();
		const firstCell = cells[0];
		const lastCell = cells.at(-1);
		if (shown !== 'month' || firstCell === undefined || lastCell === undefined) return byDay;
		for (const p of placed) {
			const start = toCalendarDate(p.start);
			for (
				let day = start.compare(firstCell) < 0 ? firstCell : start;
				day.compare(p.last) <= 0 && day.compare(lastCell) <= 0;
				day = day.add({ days: 1 })
			) {
				const k = day.toString();
				const bucket = byDay.get(k);
				if (bucket !== undefined) bucket.push(p);
				else byDay.set(k, [p]);
			}
		}
		return byDay;
	});
	const MAX_PILLS = 3;
	const weekdays = $derived(week.map((d) => dayText(d, { weekday: 'short' })));
	const compactMonthRadio = create_radio_group({
		items: () => cells.map((d) => d.toString()),
		value: () => at.toString(),
		on_change: (key) => {
			const match = cells.find((d) => d.toString() === key);
			if (match !== undefined) go(match);
		},
		orientation: 'both'
	});
	const weekStripRadio = create_radio_group({
		items: () => week.map((d) => d.toString()),
		value: () => at.toString(),
		on_change: (key) => {
			const match = week.find((d) => d.toString() === key);
			if (match !== undefined) go(match);
		},
		orientation: 'horizontal'
	});
</script>

{#snippet body({ event: e, start, end }: PlacedEvent, mode: EventRenderContext['mode'])}
	{#if event_content}{@render event_content(e, { view: shown, mode })}
	{:else}
		<span class="block truncate text-micro font-semibold leading-tight text-foreground"
			>{e.title}</span
		>
		{#if mode === 'box'}<span
				class="block truncate font-mono text-tiny tabular-nums text-muted-foreground"
				>{clock(start)} – {clock(end)}</span
			>{/if}
	{/if}
{/snippet}

<div
	class="relative flex h-full min-h-0 flex-col overflow-hidden rounded-md border bg-card"
	data-event-calendar={shown}
	bind:clientWidth={width}
>
	<header
		class={cn(
			'flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-3 sm:px-4',
			views.length > 1 ? 'pt-2.5' : 'py-2.5'
		)}
	>
		<div
			class={cn('flex min-w-0 flex-1 flex-nowrap items-center gap-1', views.length > 1 && 'pb-2.5')}
		>
			<Button
				variant="ghost"
				size="icon"
				class="shrink-0"
				aria-label={t('previous')}
				onclick={() => go(step(shown, at, -1))}
				><Icon icon="lucide:chevron-left" class="size-4" /></Button
			>
			<Button
				variant="ghost"
				class="shrink-0 px-2 text-xs sm:px-2.5"
				onclick={() => go(toCalendarDate(now))}>{t('today')}</Button
			>
			<Button
				variant="ghost"
				size="icon"
				class="shrink-0"
				aria-label={t('next')}
				onclick={() => go(step(shown, at, 1))}
				><Icon icon="lucide:chevron-right" class="size-4" /></Button
			>
			<span class="ml-1 min-w-0 truncate text-sm font-semibold select-none sm:ml-2">{title}</span>
			{#if readonly}
				<span
					data-calendar-readonly
					class="border-border bg-muted/60 text-muted-foreground ml-1.5 inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-micro font-medium sm:ml-2"
				>
					<Icon icon="lucide:lock" class="size-3" />
					<span class="hidden sm:inline">{t('readOnly')}</span>
				</span>
			{/if}
			{#if actions}<div class="ml-1.5 shrink-0 sm:ml-2">{@render actions()}</div>{/if}
		</div>
		{#if views.length > 1}
			<TabStrip
				level={2}
				class="w-auto max-w-full self-end border-b-0"
				label={t('calendarView')}
				value={shown}
				items={views.map((v) => ({
					name: v,
					title: v === 'timeline' ? t('calendarTimeline') : t(v)
				}))}
				on_value_change={(v) => {
					const next = views.find((x) => x === v);
					if (next !== undefined) pick(next);
				}}
			/>
		{/if}
	</header>

	{#if shown === 'timeline'}
		{@const weekEnd = week_start.add({ days: 7 })}
		{@const weekStartMs = week_start.toDate('UTC').getTime()}
		{@const weekSpanMs = 7 * 86_400_000}
		{#if compact}
			{@const visibleResources =
				timelineResourceFilter !== null &&
				timelineResources.some((r) => r.id === timelineResourceFilter)
					? timelineResources.filter((r) => r.id === timelineResourceFilter)
					: timelineResources}
			<div
				class="flex min-h-0 flex-1 flex-col overflow-auto overscroll-contain"
				data-calendar-timeline
				data-calendar-timeline-compact
			>
				{#if timelineResources.length > 1}
					<div class="border-border bg-card sticky top-0 z-10 border-b px-3 py-2">
						<Combobox
							aria-label={t('calendarResource')}
							placeholder={t('calendarResource')}
							clearable
							options={timelineResources.map((r) => ({
								value: r.id,
								label: r.label,
								...(r.sublabel === undefined ? {} : { description: r.sublabel })
							}))}
							value={timelineResourceFilter}
							on_change={(next) => (timelineResourceFilter = next)}
						/>
					</div>
				{/if}
				<div class="divide-border divide-y">
					{#each visibleResources as res (res.id)}
						{@const rowEvents = placed.filter(
							(p) =>
								(p.event.resource ?? 'unassigned') === res.id &&
								p.end.compare(week_start) > 0 &&
								p.start.compare(weekEnd) < 0
						)}
						<section class="flex flex-col gap-1.5 px-3 py-2.5" data-timeline-row={res.id}>
							<div class="flex min-w-0 items-baseline justify-between gap-2">
								<span class="truncate text-xs font-semibold">{res.label}</span>
								{#if res.sublabel}
									<span class="text-muted-foreground truncate text-micro">{res.sublabel}</span>
								{/if}
							</div>
							{#if rowEvents.length === 0}
								<p class="text-muted-foreground text-xs">{t('noResults')}</p>
							{:else}
								<div class="flex flex-col gap-1">
									{#each rowEvents as p (p.event.id)}
										{@const e = p.event}
										{@const editable = canMoveEvents && e.editable !== false}
										<button
											type="button"
											data-event={e.id}
											data-event-locked={!editable || undefined}
											title={editable ? e.title : (e.locked_reason ?? t('calendarLocked'))}
											onclick={() => handleEventClick(p)}
											class={cn(
												'flex min-h-9 w-full min-w-0 items-center gap-2 rounded border px-2.5 py-1.5 text-left text-xs transition-colors active:bg-accent/60',
												editable
													? 'bg-card border-border hover:border-brand/60 cursor-pointer'
													: 'border-muted-foreground/35 bg-muted/25 text-muted-foreground cursor-default border-dashed'
											)}
											style:border-left="3px solid {e.color ?? 'var(--color-brand)'}"
										>
											<span class="min-w-0 flex-1">
												<span class="block truncate font-medium text-foreground">{e.title}</span>
												<span class="text-muted-foreground block truncate text-micro tabular-nums">
													{dayText(toCalendarDate(p.start), { weekday: 'short', day: 'numeric' })}
													{#if isTimed(p)}
														· {clock(p.start)} – {clock(p.end)}
													{/if}
												</span>
											</span>
											{#if !editable}
												<Icon icon="lucide:lock" class="size-3 shrink-0 opacity-70" />
											{/if}
										</button>
									{/each}
								</div>
							{/if}
						</section>
					{/each}
				</div>
			</div>
		{:else}
			<div class="min-h-0 flex-1 overflow-auto overscroll-contain" data-calendar-timeline>
				<div class="min-w-[680px]">
					<div
						class="bg-surface-table-header border-border sticky top-0 z-20 grid grid-cols-[7rem_1fr] border-b text-xs font-medium text-muted-foreground sm:grid-cols-[11rem_1fr]"
					>
						<div
							class="bg-surface-table-header border-border sticky left-0 z-30 border-r px-3 py-2"
						>
							{t('calendarResource')}
						</div>
						<div class="grid grid-cols-7">
							{#each week as d (d.toString())}
								<div
									class={cn(
										'border-border border-l px-2 py-1.5 text-center',
										isSameDay(d, now) && 'bg-brand/10 text-brand-text'
									)}
								>
									<div>{dayText(d, { weekday: 'short' })}</div>
									<div class="text-micro font-normal opacity-80">{d.day}</div>
								</div>
							{/each}
						</div>
					</div>
					{#each timelineResources as res (res.id)}
						{@const rowEvents = placed.filter(
							(p) =>
								(p.event.resource ?? 'unassigned') === res.id &&
								p.end.compare(week_start) > 0 &&
								p.start.compare(weekEnd) < 0
						)}
						<div
							class="border-border grid grid-cols-[7rem_1fr] border-b last:border-b-0 sm:grid-cols-[11rem_1fr]"
							data-timeline-row={res.id}
						>
							<div
								class="bg-card border-border sticky left-0 z-10 flex flex-col justify-center border-r px-3 py-2"
							>
								<span class="truncate text-xs font-medium">{res.label}</span>
								{#if res.sublabel}
									<span class="text-muted-foreground truncate text-micro">{res.sublabel}</span>
								{/if}
							</div>
							<div class="relative min-h-12">
								<div class="pointer-events-none absolute inset-0 grid grid-cols-7">
									{#each week as d (d.toString())}
										<div
											class={cn(
												'border-border border-l',
												isWeekend(d) && 'bg-surface-weekend',
												isSameDay(d, now) && !isWeekend(d) && 'bg-brand/10'
											)}
										></div>
									{/each}
								</div>
								<div class="relative flex flex-col gap-1 py-1.5">
									{#each rowEvents as p (p.event.id)}
										{@const e = p.event}
										{@const leftPct = Math.max(
											0,
											((p.start.toDate('UTC').getTime() - weekStartMs) / weekSpanMs) * 100
										)}
										{@const rightPct = Math.min(
											100,
											((p.end.toDate('UTC').getTime() - weekStartMs) / weekSpanMs) * 100
										)}
										{@const widthPct = Math.max(4, rightPct - leftPct)}
										{@const editable = canMoveEvents && e.editable !== false}
										<div class="relative h-6 pointer-coarse:h-8">
											<button
												type="button"
												data-event={e.id}
												data-event-locked={!editable || undefined}
												title={editable ? e.title : (e.locked_reason ?? t('calendarLocked'))}
												onclick={() => handleEventClick(p)}
												class={cn(
													'absolute top-0 flex h-6 items-center gap-1 overflow-hidden rounded border px-2 text-left text-xs transition-colors [--hit-target:0px] pointer-coarse:h-8',
													editable
														? 'bg-card border-border hover:border-brand/60 cursor-pointer'
														: 'border-muted-foreground/35 bg-muted/25 text-muted-foreground cursor-default border-dashed'
												)}
												style:left="{leftPct}%"
												style:width="{widthPct}%"
												style:border-left="3px solid {e.color ?? 'var(--color-brand)'}"
											>
												<span class="truncate font-medium">{e.title}</span>
												{#if !editable}
													<Icon icon="lucide:lock" class="ml-auto size-2.5 shrink-0 opacity-70" />
												{/if}
											</button>
										</div>
									{/each}
								</div>
							</div>
						</div>
					{/each}
				</div>
			</div>
		{/if}
	{:else if shown === 'month' && compact}
		<div
			class="min-h-0 flex-1 overflow-auto overscroll-contain [overflow-anchor:none]"
			data-calendar-compact
		>
			<div
				class="grid grid-cols-7 px-2 pt-1 text-center"
				{...compactMonthRadio.root_attrs()}
				aria-label={title}
			>
				{#each weekdays as w (w)}<span class="py-1 text-overline text-muted-foreground">{w}</span
					>{/each}
				{#each cells as d (d.toString())}
					{@const dayKey = d.toString()}
					{@const list = monthEvents.get(dayKey) ?? []}
					<button
						{...compactMonthRadio.item_attrs(dayKey)}
						{@attach compactMonthRadio.item(dayKey)}
						class={cn(
							'flex h-11 flex-col items-center justify-center gap-0.5 rounded-md text-xs font-semibold [--hit-target:0px]',
							d.month !== at.month && 'text-muted-foreground',
							isSameDay(d, at) && 'bg-accent'
						)}
						aria-pressed={isSameDay(d, at)}
						data-day={d.day}
					>
						<span
							class={cn(
								'grid size-6 place-items-center rounded-full',
								isSameDay(d, now) && 'bg-brand text-brand-foreground'
							)}>{d.day}</span
						>
						<span class="flex h-1 gap-0.5" aria-hidden="true">
							{#each list.slice(0, 3) as { event } (event.id)}<span
									class="size-1 rounded-full"
									style:background={event.color ?? 'var(--color-brand)'}
								></span>{/each}
						</span>
					</button>
				{/each}
			</div>
			<div class="mt-1 flex items-center justify-between gap-2 border-t px-4 py-1.5">
				<span class="min-w-0 truncate text-xs font-semibold text-muted-foreground">
					{dayText(at, { weekday: 'short', month: 'short', day: 'numeric' })}
				</span>
				{#if canCreateSlots}
					<Button
						type="button"
						variant="ghost"
						class="h-7 shrink-0 gap-1 px-2 text-xs pointer-coarse:min-h-9"
						aria-label={t('calendarNewEvent')}
						data-calendar-compact-add
						onclick={() => {
							const slotStart = toCalendarDateTime(at).add({ hours: 9 }).toDate(zone);
							const slotEnd = toCalendarDateTime(at).add({ hours: 10 }).toDate(zone);
							handleSlotCreate({ start: slotStart, end: slotEnd });
						}}
					>
						<Icon icon="lucide:plus" class="size-3.5 shrink-0" />
						<span>{t('add')}</span>
					</Button>
				{/if}
			</div>
			<ul class="divide-y border-t" data-calendar-agenda>
				{#if agendaWin.on}
					<li
						aria-hidden="true"
						class="border-0"
						{@attach agendaWin.anchor}
						style:height="{agendaWin.before}px"
					></li>
				{/if}
				{#each agendaWin.slice(agendaEvents) as p (p.event.id)}
					{@const e = p.event}
					<li {@attach agendaWin.measure(String(e.id))}>
						<button
							type="button"
							class="flex w-full min-w-0 items-stretch gap-2 px-4 py-2 text-left"
							data-event={e.id}
							onclick={() => handleEventClick(p)}
						>
							<span
								class="w-0.75 shrink-0 rounded-full"
								style:background={e.color ?? 'var(--color-brand)'}
							></span>
							<span class="min-w-0 flex-1">{@render body(p, isTimed(p) ? 'box' : 'bar')}</span>
						</button>
					</li>
				{:else}
					<li class="px-4 py-3 text-xs text-muted-foreground">{t('noResults')}</li>
				{/each}
				{#if agendaWin.on && agendaWin.after > 0}
					<li aria-hidden="true" class="border-0" style:height="{agendaWin.after}px"></li>
				{/if}
			</ul>
		</div>
	{:else if shown === 'month'}
		<div class="mx-4 grid grid-cols-7 border-b text-center">
			{#each weekdays as w (w)}<span class="py-1.5 text-overline text-muted-foreground">{w}</span
				>{/each}
		</div>
		<div
			class="mx-4 mb-4 grid min-h-0 flex-1 grid-cols-7 gap-px overflow-auto bg-border p-px"
			style:grid-template-rows="repeat({cells.length / 7}, minmax(6rem, 1fr))"
		>
			{#each cells as d (d.toString())}
				{@const list = monthEvents.get(d.toString()) ?? []}
				<div
					class={cn(
						'flex min-w-0 flex-col gap-0.5 overflow-hidden bg-surface-active p-1',
						isWeekend(d) && 'bg-surface-weekend',
						d.month !== at.month && 'bg-surface-subtle text-muted-foreground'
					)}
					data-day={d.day}
				>
					<button
						type="button"
						class={cn(
							'grid size-6.5 place-items-center self-start rounded-full text-xs font-semibold [--hit-target:0px] hover:bg-accent',
							isSameDay(d, now) && 'bg-brand text-brand-foreground hover:bg-brand'
						)}
						onclick={() => {
							go(d);
							pick('day');
						}}>{d.day}</button
					>
					{#each list.slice(0, MAX_PILLS) as p (p.event.id)}
						{@const e = p.event}
						<button
							type="button"
							class="flex min-w-0 items-center gap-1 rounded-full bg-surface-event-chip px-1.5 py-0.5 text-left text-foreground [--hit-target:0px] hover:brightness-95"
							onclick={() => handleEventClick(p)}
							data-event={e.id}
						>
							<span
								class="size-1.25 shrink-0 rounded-full"
								style:background={e.color ?? 'var(--color-brand)'}
							></span>
							<span class="min-w-0 flex-1">{@render body(p, 'pill')}</span>
						</button>
					{/each}
					{#if list.length > MAX_PILLS}<button
							type="button"
							class="rounded-sm px-1.5 text-left text-tiny font-medium text-muted-foreground [--hit-target:0px] hover:bg-accent"
							onclick={() => {
								go(d);
								pick('day');
							}}>{t('more').replace('{n}', String(list.length - MAX_PILLS))}</button
						>{/if}
				</div>
			{/each}
		</div>
	{:else}
		{#if strip}
			<div
				class="grid shrink-0 grid-cols-7 border-b px-2 py-1"
				data-calendar-strip
				{...weekStripRadio.root_attrs()}
				aria-label={title}
			>
				{#each week as d (d.toString())}
					{@const dayKey = d.toString()}
					<button
						{...weekStripRadio.item_attrs(dayKey)}
						{@attach weekStripRadio.item(dayKey)}
						class={cn(
							'flex flex-col items-center gap-0.5 rounded-md py-1 [--hit-target:0px]',
							isSameDay(d, at) && 'bg-accent'
						)}
						aria-pressed={isSameDay(d, at)}
					>
						<span class="text-tiny text-muted-foreground">{dayText(d, { weekday: 'short' })}</span>
						<span
							class={cn(
								'grid size-6 place-items-center rounded-full text-xs font-semibold',
								isSameDay(d, now) && 'bg-brand text-brand-foreground'
							)}>{d.day}</span
						>
					</button>
				{/each}
			</div>
		{/if}
		<div
			bind:this={scroller}
			class={cn(
				'min-h-0 flex-1 overflow-auto overscroll-contain [overflow-anchor:none]',
				!compact && 'mx-4 mb-4'
			)}
			data-calendar-scroll
		>
			<div class="relative" style:min-width="calc(3.5rem + {n * col_width}px)">
				<!-- the day headings and the all-day band stay pinned above the scrolling grid -->
				<div class="sticky top-0 z-20 border-b bg-card">
					{#if !strip}<div class="flex">
							<div class="w-14 shrink-0"></div>
							{#each days as d (d.toString())}
								<div
									class={cn(
										'flex flex-1 flex-col items-center py-1.5',
										isWeekend(d) && 'bg-surface-weekend'
									)}
								>
									<span
										class={cn(
											'text-xs font-medium',
											isSameDay(d, now) ? 'text-brand-text' : 'text-muted-foreground'
										)}>{dayText(d, { weekday: 'short' })}</span
									>
									<span
										class={cn(
											'grid size-6.5 place-items-center rounded-full text-sm font-semibold',
											isSameDay(d, now) && 'bg-brand text-brand-foreground'
										)}>{d.day}</span
									>
								</div>
							{/each}
						</div>{/if}
					{#if barRows > 0}
						<div class="relative ml-14 border-t" style:height="{barRows * barStep + 4}px">
							{#each bars.filter((b) => b.row < barRows) as b (b.p.event.id)}
								{@const e = b.p.event}
								{@const barEditable = canMoveEvents && e.editable !== false}
								<button
									type="button"
									class={cn(
										'absolute flex h-5 items-center gap-1 rounded-full bg-surface-event-chip px-2 text-left text-foreground [--hit-target:0px] pointer-coarse:h-8',
										!barEditable &&
											'border border-dashed border-muted-foreground/45 text-muted-foreground'
									)}
									data-event={e.id}
									data-event-locked={!barEditable || undefined}
									title={barEditable
										? undefined
										: (e.locked_reason ?? t('calendarLockedCannotEdit'))}
									style:left="calc({b.from} * 100% / {n} + 2px)"
									style:width="calc({b.span} * 100% / {n} - 4px)"
									style:top="{b.row * barStep + 2}px"
									onclick={() => handleEventClick(b.p)}
								>
									<span
										class="size-1.25 shrink-0 rounded-full"
										style:background={e.color ?? 'var(--color-brand)'}
									></span>
									<span class="min-w-0 flex-1">{@render body(b.p, 'bar')}</span>
									{#if !barEditable}
										<Icon icon="lucide:lock" class="text-muted-foreground size-2.5 shrink-0" />
									{/if}
								</button>
							{/each}
						</div>
					{/if}
				</div>
				<div class="flex">
					<div
						class="sticky left-0 z-10 w-14 shrink-0 bg-card select-none"
						style:height="{height}px"
					>
						<!-- each label centred on its hour line; the first sits below the top edge -->
						{#each Array.from({ length: end_hour - start_hour }, (_, i) => i) as i (i)}
							<span
								class="absolute right-2 font-mono text-tiny leading-none text-muted-foreground tabular-nums {i >
								0
									? '-translate-y-1/2'
									: ''}"
								style:top="{i * hour_height + (i === 0 ? 2 : 0)}px"
								>{String(start_hour + i).padStart(2, '0')}:00</span
							>
						{/each}
					</div>
					<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
					<div
						bind:this={grid}
						{@attach dragGesture({ mode: 'create' })}
						data-calendar-grid
						class={cn(
							'relative flex-1 bg-surface-active select-none',
							canCreateSlots && !touch.current && 'touch-none cursor-crosshair'
						)}
						style:height="{height}px"
						onclick={tapSlot}
					>
						{#each columns as column, col (column.day.toString())}
							{@const d = column.day}
							<div
								class={cn(
									'pointer-events-none absolute inset-y-0 border-l border-border',
									isWeekend(d) && 'bg-surface-weekend',
									isSameDay(d, now) && !isWeekend(d) && 'bg-brand/10'
								)}
								style:left="calc({col} * 100% / {n})"
								style:width="calc(100% / {n})"
								style:background-image="repeating-linear-gradient(to bottom, var(--color-border) 0
								1px, transparent 1px {hour_height}px)"
							></div>
							{#each column.events as p (p.event.id)}
								{@const e = p.event}
								{@const l = column.lanes.get(e.id) ?? { lane: 0, of: 1 }}
								{@const top = px(p.start)}
								{@const editable = canMoveEvents && e.editable !== false}
								<div
									class={cn(
										'absolute overflow-hidden rounded-md border bg-card text-left transition-colors hover:border-input [--hit-target:0px]',
										editable
											? 'cursor-grab active:cursor-grabbing'
											: 'border-muted-foreground/35 bg-muted/25 text-muted-foreground cursor-default border-dashed',
										drag !== null &&
											drag.mode !== 'create' &&
											drag.placed.event.id === e.id &&
											'opacity-40'
									)}
									style:top="{top}px"
									style:height="{Math.max(touch.current ? 24 : 12, px(p.end) - top)}px"
									style:left="calc(({col} + {l.lane / l.of}) * 100% / {n} + 2px)"
									style:width="calc(100% / {n * l.of} - 4px)"
									role="button"
									tabindex="0"
									title={editable ? undefined : (e.locked_reason ?? t('calendarLockedCannotMove'))}
									data-event={e.id}
									data-event-locked={!editable || undefined}
									{@attach dragGesture({ mode: 'move', placed: p })}
									onclick={() => {
										if (!suppressClick) handleEventClick(p);
									}}
									onkeydown={(k) => {
										if (k.key === 'Enter' || k.key === ' ') {
											k.preventDefault();
											handleEventClick(p);
										}
									}}
								>
									<div class="h-0.75" style:background={e.color ?? 'var(--color-brand)'}></div>
									<div class={cn('min-w-0 px-1.5 py-1', !editable && 'pr-5')}>
										{@render body(p, 'box')}
									</div>
									{#if !editable}
										<Icon
											icon="lucide:lock"
											class="text-muted-foreground pointer-events-none absolute top-1.5 right-1.5 size-3"
										/>
									{/if}
									{#if editable && !touch.current}
										<div
											class="absolute inset-x-0 bottom-0 h-2.5 cursor-s-resize hover:bg-brand/10"
											{@attach dragGesture({ mode: 'resize', placed: p })}
										></div>
									{/if}
								</div>
							{/each}
							{#if isSameDay(d, now)}
								{@const top = px(now)}
								{#if top >= 0 && top <= height}
									<div
										class="pointer-events-none absolute z-10 h-px bg-brand"
										style:top="{top}px"
										style:left="calc({col} * 100% / {n})"
										style:width="calc(100% / {n})"
									>
										<span class="absolute -top-1 -left-1 size-2 rounded-full bg-brand"></span>
									</div>
								{/if}
							{/if}
						{/each}
						{#if preview && drag}
							<div
								class="pointer-events-none absolute z-30 rounded-md border-2 border-dashed border-brand bg-brand/15 opacity-50"
								style:top="{preview.top}px"
								style:height="{preview.h}px"
								style:left="calc({drag.col} * 100% / {n} + 2px)"
								style:width="calc(100% / {n} - 4px)"
							></div>
						{/if}
					</div>
				</div>
			</div>
		</div>
	{/if}

	{#if modelProps !== null}
		<div bind:this={dialogHost} class="contents">
			{#if dialogHost !== null}
				<PortalConfig to={dialogHost}>
					<Dialog.Root
						open={eventDialog._tag !== 'closed'}
						on_open_change={(open) => {
							if (!open) eventDialog = { _tag: 'closed' };
						}}
					>
						{#if eventDialog._tag !== 'closed'}
							{@const dialog = eventDialog}
							{@const canSubmit = dialog._tag === 'create' ? canCreateSlots : dialog.editable}
							{@const isConditionalAction =
								dialog._tag === 'create'
									? createGrant === 'conditional'
									: updateGrant === 'conditional'}
							<Dialog.Content class="max-w-md gap-3 p-4 sm:p-5" data-event-popover={dialog._tag}>
								<Dialog.Header>
									<Dialog.Title class="text-sm font-semibold">
										{dialog._tag === 'create' ? t('calendarNewEvent') : t('calendarEditEvent')}
									</Dialog.Title>
								</Dialog.Header>

								<form
									class="flex flex-col gap-3"
									onsubmit={(e) => {
										e.preventDefault();
										submitEventDialog();
									}}
								>
									{#if dialog._tag === 'edit' && !dialog.editable && dialog.locked_reason !== null}
										<p
											class="text-muted-foreground flex items-center gap-1 text-micro"
											data-event-popover-locked
										>
											<Icon icon="lucide:lock" class="size-3 shrink-0" />
											<span>{dialog.locked_reason}</span>
										</p>
									{/if}

									{#if titleField !== undefined}
										<label class="flex flex-col gap-1 text-xs">
											<span class="text-muted-foreground">{t('calendarTitle')}</span>
											<input
												type="text"
												value={dialog.title}
												disabled={!canSubmit ||
													!canWriteField(titleField, dialog._tag) ||
													dialog.phase === 'saving'}
												oninput={(e) => {
													if (eventDialog._tag !== 'closed') {
														eventDialog = { ...eventDialog, title: e.currentTarget.value };
													}
												}}
												data-event-popover-title
												class="bg-surface-input border-border-control h-8 rounded-control border px-2.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
											/>
										</label>
									{/if}

									<div class="grid grid-cols-1 gap-2.5">
										<div class="flex flex-col gap-1 text-xs">
											<span class="text-muted-foreground">{t('calendarStart')}</span>
											<input type="hidden" value={dialog.start} data-event-popover-start />
											<DateInput
												{ctx}
												of={isDateOnly ? 'date' : 'instant'}
												value={dialogDateForInput(dialog.start)}
												disabled={!canSubmit || dialog.phase === 'saving'}
												on_change={(next) => {
													if (eventDialog._tag !== 'closed') {
														eventDialog = { ...eventDialog, start: inputDateToDialog(next) };
													}
												}}
											/>
										</div>
										<div class="flex flex-col gap-1 text-xs">
											<span class="text-muted-foreground">{t('calendarEnd')}</span>
											<input type="hidden" value={dialog.end} data-event-popover-end />
											<DateInput
												{ctx}
												of={isDateOnly ? 'date' : 'instant'}
												value={dialogDateForInput(dialog.end)}
												disabled={!canSubmit || dialog.phase === 'saving'}
												on_change={(next) => {
													if (eventDialog._tag !== 'closed') {
														eventDialog = { ...eventDialog, end: inputDateToDialog(next) };
													}
												}}
											/>
										</div>
									</div>

									{#if resourceField !== undefined}
										<div class="flex flex-col gap-1 text-xs" data-event-popover-resource>
											<span class="text-muted-foreground">{t('calendarResource')}</span>
											{#if timelineResources.length > 0}
												<Combobox
													aria-label={t('calendarResource')}
													placeholder={t('calendarUnassigned')}
													clearable
													disabled={!canSubmit ||
														!canWriteField(resourceField, dialog._tag) ||
														dialog.phase === 'saving'}
													options={timelineResources.map((res) => ({
														value: res.id,
														label: res.label,
														...(res.sublabel === undefined ? {} : { description: res.sublabel })
													}))}
													value={dialog.resource || null}
													on_change={(next) => {
														if (eventDialog._tag !== 'closed') {
															eventDialog = { ...eventDialog, resource: next ?? '' };
														}
													}}
												/>
											{:else}
												<input
													type="text"
													aria-label={t('calendarResource')}
													value={dialog.resource}
													disabled={!canSubmit ||
														!canWriteField(resourceField, dialog._tag) ||
														dialog.phase === 'saving'}
													oninput={(e) => {
														if (eventDialog._tag !== 'closed') {
															eventDialog = { ...eventDialog, resource: e.currentTarget.value };
														}
													}}
													class="bg-surface-input border-border-control h-8 rounded-control border px-2.5 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-60"
												/>
											{/if}
										</div>
									{/if}

									{#if dialog.error !== null}
										<p role="alert" class="text-destructive text-xs" data-event-popover-error>
											{dialog.error}
										</p>
									{/if}

									<Dialog.Footer
										class="mt-1 flex-row items-center justify-between gap-2 max-sm:flex-row max-sm:items-center max-sm:[&>*]:w-auto sm:justify-between"
									>
										{#if dialog._tag === 'edit'}
											<Button
												type="button"
												variant="ghost"
												class="px-2 text-xs"
												data-event-popover-open
												onclick={() => {
													const id = dialog.id;
													const modelName = modelProps.of;
													eventDialog = { _tag: 'closed' };
													open_record(modelName, id);
												}}
											>
												{t('calendarOpenRecord')}
											</Button>
										{:else}
											<span class="hidden sm:block"></span>
										{/if}
										<div class="ml-auto flex items-center gap-1.5">
											<Button
												type="button"
												variant="ghost"
												class="px-2.5 text-xs"
												data-event-popover-cancel
												onclick={() => (eventDialog = { _tag: 'closed' })}
											>
												{t('cancel')}
											</Button>
											{#if canSubmit}
												<Button
													type="submit"
													variant="default"
													class={cn('px-3 text-xs', isConditionalAction && 'border border-dashed')}
													disabled={dialog.phase === 'saving'}
													data-event-popover-save
												>
													{dialog.phase === 'saving' ? t('saving') : t('save')}
												</Button>
											{/if}
										</div>
									</Dialog.Footer>
								</form>
							</Dialog.Content>
						{/if}
					</Dialog.Root>
				</PortalConfig>
			{/if}
		</div>
	{/if}
</div>
