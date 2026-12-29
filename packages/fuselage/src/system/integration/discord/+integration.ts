import { integration } from '../../../decl/runtime/integration.ts';

export default integration('discord', {
	description: 'Connect a Discord bot to server channels and direct messages.',
	driver: {
		name: 'discord',
		read: 'deliveries',
		conversation: { kind: 'chat', handle: 'discord', address: '@{}' }
	}
});
