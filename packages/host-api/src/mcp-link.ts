// What a release asks of an MCP server's link (`LinksPort.request` on an `mcp` instance) and what the link answers. The
// provider holds the server's sign-ins and the tool definitions its administrator was shown; a release holds neither.
import { Schema } from 'effect';

/** A request to a connected MCP server. */
export const McpLinkRequest = Schema.Union([
	/** The server's tools as the owner was shown them. */
	Schema.Struct({ op: Schema.Literal('tools') }),
	Schema.Struct({
		op: Schema.Literal('call'),
		tool: Schema.String,
		arguments: Schema.Record(Schema.String, Schema.Json)
	}),
	/** The owner has seen these tools as the server now defines them. */
	Schema.Struct({ op: Schema.Literal('approve'), tools: Schema.Array(Schema.String) }),
	/** Reads the server's tools again now. */
	Schema.Struct({ op: Schema.Literal('refresh') })
]);
export type McpLinkRequest = typeof McpLinkRequest.Type;
/** One tool of a server: the definition the owner saw, or for a new one the server's own. */
export const McpLinkTool = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	input: Schema.Json,
	/** The server marks it as changing nothing. A claim, not a proof. */
	read_only: Schema.Boolean,
	/**
	 * `seen`: as the owner saw it. `changed`: the server defines it differently now, and this is still the
	 * definition that was seen. `new`: the owner has not seen it, so no model is offered it.
	 */
	state: Schema.Literals(['seen', 'changed', 'new'])
});
export type McpLinkTool = typeof McpLinkTool.Type;
/** A server's tools (`HOST_API` v7); `listed` is false until a sign-in has read them. */
export const McpLinkTools = Schema.Struct({
	listed: Schema.Boolean,
	tools: Schema.Array(McpLinkTool)
});
export type McpLinkTools = typeof McpLinkTools.Type;
/** A call's answer: the tool's result. */
export const McpLinkAnswer = Schema.Struct({ result: Schema.Json });
export type McpLinkAnswer = typeof McpLinkAnswer.Type;
