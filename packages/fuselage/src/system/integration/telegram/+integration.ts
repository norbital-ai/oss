import { integration } from '../../../decl/runtime/integration.ts';

export default integration('telegram', {
	description: 'Connect a Telegram bot for chats and groups.',
	driver: {
		name: 'telegram',
		read: 'deliveries',
		conversation: { kind: 'chat', handle: 'telegram' }
	}
});
