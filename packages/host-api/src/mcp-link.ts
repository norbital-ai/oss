// What a release asks of an MCP server's link (`LinksPort.request` on an `mcp` instance) and what the link answers. The
// provider holds the server's sign-ins and the tool definitions its administrator was shown; a release holds neither.
import { Schema } from 'effect';

/** A request to a connected MCP server. `member` is the acting member, set by the release and never by a model. */
export const McpLinkRequest = Schema.Union([
	/** The server's tools as the administrator was shown them. */
	Schema.Struct({ op: Schema.Literal('tools') }),
	Schema.Struct({
		op: Schema.Literal('call'),
		tool: Schema.String,
		arguments: Schema.Record(Schema.String, Schema.Json),
		member: Schema.NullOr(Schema.String)
	}),
	/** Starts the member's own sign-in to a server whose account is each person's own. */
	Schema.Struct({ op: Schema.Literal('sign_in'), member: Schema.String }),
	/** The administrator has seen these tools as the server now defines them. */
	Schema.Struct({ op: Schema.Literal('approve'), tools: Schema.Array(Schema.String) }),
	/** Reads the server's tools again now. */
	Schema.Struct({ op: Schema.Literal('refresh'), member: Schema.NullOr(Schema.String) })
]);
export type McpLinkRequest = typeof McpLinkRequest.Type;
/** One tool of a server: the definition the administrator saw, or for a new one the server's own. */
export const McpLinkTool = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	input: Schema.Json,
	/** The server marks it as changing nothing. A claim, not a proof. */
	read_only: Schema.Boolean,
	/**
	 * `seen`: as the administrator saw it. `changed`: the server defines it differently now, and this is still the
	 * definition that was seen. `new`: the administrator has not seen it, so no model is offered it.
	 */
	state: Schema.Literals(['seen', 'changed', 'new'])
});
export type McpLinkTool = typeof McpLinkTool.Type;
/** A server's tools; `listed` is false until a sign-in has read them. */
export const McpLinkTools = Schema.Struct({
	account: Schema.Literals(['workspace', 'personal']),
	listed: Schema.Boolean,
	tools: Schema.Array(McpLinkTool)
});
export type McpLinkTools = typeof McpLinkTools.Type;
/** A call's answer: the tool's result, or where the acting member signs in first. */
export const McpLinkAnswer = Schema.Union([
	Schema.Struct({ result: Schema.Json }),
	Schema.Struct({ sign_in: Schema.String })
]);
export type McpLinkAnswer = typeof McpLinkAnswer.Type;
/** A member's sign-in: where to make it, or that it stands. */
export const McpLinkSignIn = Schema.Union([
	Schema.Struct({ url: Schema.String }),
	Schema.Struct({ signed_in: Schema.Literal(true) })
]);
export type McpLinkSignIn = typeof McpLinkSignIn.Type;
