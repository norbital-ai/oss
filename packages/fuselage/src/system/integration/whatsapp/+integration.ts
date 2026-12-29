import { integration } from '../../../decl/runtime/integration.ts';

export default integration('whatsapp', {
	description: 'Connect a workspace WhatsApp number for chats and groups.',
	driver: {
		name: 'whatsapp',
		read: 'deliveries',
		conversation: { kind: 'chat', handle: 'phone', address: '{}@s.whatsapp.net' },
		personal: true
	}
});
