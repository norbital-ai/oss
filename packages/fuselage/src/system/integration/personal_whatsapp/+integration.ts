import { integration } from '../../../decl/runtime/integration.ts';

export default integration('personal_whatsapp', {
	description: 'Sync your personal WhatsApp chats read-only for your own use.',
	scope: 'personal',
	driver: {
		name: 'whatsapp',
		read: 'deliveries',
		conversation: { kind: 'chat', handle: 'phone', address: '{}@s.whatsapp.net' },
		personal: true
	}
});
