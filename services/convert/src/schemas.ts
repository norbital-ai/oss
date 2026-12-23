// Wire and queue schemas shared between the HTTP server and isolated ingest workers.
import { Schema } from 'effect';
import { PAPER, STYLED, TARGETS, type Target } from './convert.ts';

export const TargetSchema = Schema.declare(
	(value: unknown): value is Target => typeof value === 'string' && Object.hasOwn(TARGETS, value)
).annotate({ message: `to is one of ${Object.keys(TARGETS).join(', ')}.` });

export const PaperSchema = Schema.declare(
	(value: unknown): value is keyof typeof PAPER =>
		typeof value === 'string' && Object.hasOwn(PAPER, value)
).annotate({ message: `page is a pdf's, one of ${Object.keys(PAPER).join(', ')}.` });

export const ConvertRequest = Schema.Struct({
	from: Schema.Literals(['markdown', 'html', 'layout-html']).annotate({
		message: "from is 'markdown', 'html' or 'layout-html'."
	}),
	to: TargetSchema,
	source: Schema.NonEmptyString.annotate({
		message: 'source is the non-empty document text.'
	}),
	page: Schema.optionalKey(PaperSchema),
	landscape: Schema.optionalKey(
		Schema.Boolean.annotate({ message: "landscape is a pdf's, true or false." })
	)
}).check(
	Schema.makeFilter((request) => {
		if (request.to === 'pdf') return;
		if (request.from === 'layout-html') return 'Layout HTML requires PDF.';
		if (request.page !== undefined)
			return `page is a pdf's, one of ${Object.keys(PAPER).join(', ')}.`;
		if (request.landscape !== undefined) return "landscape is a pdf's, true or false.";
	})
);

export const ConvertBody = Schema.Struct({
	...ConvertRequest.fields,
	reference: Schema.optionalKey(
		Schema.String.annotate({
			message: `reference is base64 of a ${STYLED.join(', ')} that styles one.`
		})
	)
}).check(
	Schema.makeFilter((body) => {
		if (body.to !== 'pdf') {
			if (body.from === 'layout-html') return 'Layout HTML requires PDF.';
			if (body.page !== undefined)
				return `page is a pdf's, one of ${Object.keys(PAPER).join(', ')}.`;
			if (body.landscape !== undefined) return "landscape is a pdf's, true or false.";
		}
		if (body.reference !== undefined && !STYLED.includes(body.to))
			return `reference is base64 of a ${STYLED.join(', ')} that styles one.`;
	})
);

export const StoredRequest = Schema.fromJsonString(ConvertRequest);

export const AudioOptions = Schema.Struct({
	diarize: Schema.optionalKey(Schema.Boolean),
	language: Schema.optionalKey(Schema.String),
	speakers: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
	prompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
	pictures: Schema.optionalKey(Schema.Boolean),
	page: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
	/** A locked PDF's or Office file's password: on the raw route its header, never the URL a log keeps. */
	password: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
	/** A path inside an archive: that file read as its own type. */
	entry: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024)))
});

export const StoredIngest = Schema.fromJsonString(
	Schema.Struct({
		op: Schema.Literal('ingest'),
		name: Schema.String,
		mime: Schema.String,
		options: Schema.optionalKey(AudioOptions),
		spool: Schema.String
	})
);

export const IngestBody = Schema.Struct({
	op: Schema.optionalKey(Schema.Literal('ingest')),
	name: Schema.NonEmptyString,
	mime: Schema.String,
	bytes: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9+/=\s]*$/)),
	options: Schema.optionalKey(AudioOptions)
});

export const WorkerJob = Schema.fromJsonString(
	Schema.Struct({
		name: Schema.String,
		mime: Schema.String,
		path: Schema.String,
		out: Schema.String,
		options: Schema.optionalKey(AudioOptions)
	})
);

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
/** Files in, files out. `ffmpeg` names each file after an `-i`; a kept file (`PUT /v1/kept/<sha256>`) is named by its digest. */
const transform = <const F extends Schema.Struct.Fields>(where: F) => {
	const File = Schema.Struct({ name: Schema.NonEmptyString, mime: Schema.String, ...where });
	return Schema.Union([
		Schema.Struct({
			files: Schema.Array(File).check(Schema.isMaxLength(16)),
			ffmpeg: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(200))
		}),
		Schema.Struct({ files: Schema.Tuple([File]), to: Schema.Literal('pdf') })
	]);
};
export const TransformBody = transform({ sha256: Digest });
export const StoredTransform = transform({ path: Schema.String });

export const isIngest = Schema.is(Schema.Struct({ op: Schema.Literal('ingest') }));
