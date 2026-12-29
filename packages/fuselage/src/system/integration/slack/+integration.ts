import { integration } from '../../../decl/runtime/integration.ts';

export default integration('slack', {
	description: 'Connect a Slack bot to workspace channels and direct messages.',
	driver: {
		name: 'slack',
		read: 'deliveries',
		conversation: { kind: 'chat', handle: 'slack', address: '@{}' }
	}
});
