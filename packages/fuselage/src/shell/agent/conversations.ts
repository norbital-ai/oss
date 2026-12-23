// A conversation as its reader finds it: the view it lists under, and what it is called.
import { format_handle } from '@norbital-ai/ui';
import type { AgentConversation } from '../../protocol/wire.ts';
import { humanise } from '../i18n.ts';
import type { AgentProps } from './props.ts';

type Names = Pick<AgentProps, 'envoys' | 't'>;

/** The view a conversation lists under: archived, the member's own (Web UI) or its envoy's. */
export const view_of = (one: AgentConversation): string =>
	one.archived === true
		? 'archived'
		: one.integration === null
			? 'web'
			: `envoy:${one.envoy ?? one.integration}`;
export const envoy_name = (one: AgentConversation, { envoys }: Names): string =>
	envoys[one.envoy ?? ''] ?? humanise(one.envoy ?? one.integration ?? '');
/** Its title, else a direct message's peer (the provider's address) or the group's thread. */
export function name_of(one: AgentConversation, { t }: Names): string {
	if (one.title !== null) return one.title;
	if (one.integration === null || one.thread === null) return t('Conversation');
	const handle = format_handle(null, one.thread);
	return one.peer === null ? handle : `${one.peer} (${handle})`;
}
