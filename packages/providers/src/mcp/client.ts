// Who Norbital is to an MCP server's authorization server: the client metadata a registration carries, and the
// document a server reads it from when it takes a client by its address (a client ID metadata document). A host serves
// the document at `MCP_CLIENT_METADATA_PATH` under its public origin, beside its OAuth callback.

/** Where a host serves the client metadata document. */
export const MCP_CLIENT_METADATA_PATH = '/hooks/oauth/client.json';

/** OAuth client metadata (RFC 7591) as far as we state it. */
export type McpClientMetadata = {
	client_name: string;
	redirect_uris: string[];
	grant_types: string[];
	response_types: string[];
	token_endpoint_auth_method: string;
};

/** A public client: it proves itself by PKCE and holds no secret. */
export const mcp_client_metadata = (redirect_url: string): McpClientMetadata => ({
	client_name: 'Norbital',
	redirect_uris: [redirect_url],
	grant_types: ['authorization_code', 'refresh_token'],
	response_types: ['code'],
	token_endpoint_auth_method: 'none'
});

/** The document a host answers at `MCP_CLIENT_METADATA_PATH`: the metadata, named by its own address. */
export const mcp_client_document = (
	redirect_url: string
): McpClientMetadata & { client_id: string } => ({
	client_id: new URL(MCP_CLIENT_METADATA_PATH, redirect_url).href,
	...mcp_client_metadata(redirect_url)
});
