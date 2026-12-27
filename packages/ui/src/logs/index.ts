// `@norbital-ai/ui/logs`: compact light/dark log viewer primitive and helpers.
export {
	default as LogViewer,
	type LogViewerFilterConfig,
	type LogViewerProps
} from './LogViewer.svelte';
export { default as LogInspector } from './LogInspector.svelte';
export {
	ROW_HEIGHT,
	VIRTUAL_THRESHOLD,
	densityBuckets,
	densityTick,
	entriesToCsv,
	entriesToJsonl,
	entryFilterFields,
	formatLogTime,
	logPreview,
	tagOf,
	timestampMs,
	toneOf,
	type FormattedLogTime,
	type LogDensityBucket,
	type LogLevel,
	type LogMetaItem,
	type LogPivot,
	type LogSortOrder,
	type LogTimeFormat,
	type LogToken,
	type LogTone,
	type LogViewerAction,
	type LogViewerColumn,
	type LogViewerEntry
} from './logs.js';
