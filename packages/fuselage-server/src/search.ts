import type { HostTool } from '@norbital-ai/host-api';
import { web_search_tool } from '@norbital-ai/host-api/node';

/** `web_search` on DeepSeek's search API. A refusal is the tool's answer, so the model can repair its call. */
export const webSearch = (config: { endpoint: string; credential: string }): HostTool =>
	web_search_tool({
		endpoint: config.endpoint,
		credential: config.credential,
		timeoutMs: 10_000,
		retry: false
	});
