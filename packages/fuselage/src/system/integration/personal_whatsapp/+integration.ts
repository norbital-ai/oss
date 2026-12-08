import { integration } from '../../../decl/runtime/integration.ts';

export default integration('personal_whatsapp', {
	description: 'Your own WhatsApp number: its chats sync for you. It never sends.',
	scope: 'personal',
	driver: { name: 'whatsapp', read: 'deliveries', conversation: { kind: 'chat', handle: 'phone', address: '{}@s.whatsapp.net' }, personal: true }
});
