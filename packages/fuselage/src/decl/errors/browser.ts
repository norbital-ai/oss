import { Schema } from 'effect';

/** What a person reads when nothing answered, and when the host or workspace failed: catalogue keys (`page/failure-words.ts`). */
export const CONNECTION_LOST = 'The connection was lost. Check your network and try again.';
export const FAULT =
	'Something went wrong on our side. Try again; if it keeps happening, tell an administrator.';

/** The browser's request failed below the protocol (no answer, or an answer that is no JSON); `status` is HTTP's. */
export class TransportFailed
	extends /*#__PURE__*/ Schema.TaggedError<TransportFailed>()('TransportFailed', {
		status: Schema.Number
	})
{
	readonly message = this.status === 0 ? CONNECTION_LOST : FAULT;
}

/** An answer that is not the protocol's shape. */
export class ProtocolFailed
	extends /*#__PURE__*/ Schema.TaggedError<ProtocolFailed>()('ProtocolFailed', {
		message: Schema.String
	}) {}

/** Describing a filter took longer than the client waits. */
export class DescribeTimeout
	extends /*#__PURE__*/ Schema.TaggedError<DescribeTimeout>()('DescribeTimeout', {})
{
	readonly message = 'Describing this filter took too long. Try again.';
}
