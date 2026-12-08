import { integration } from '../../../decl/runtime/integration.ts';

export default integration('whatsapp', {
	description: 'WhatsApp: a workspace number, its chats and groups.',
	driver: { name: 'whatsapp', read: 'deliveries', conversation: { kind: 'chat', handle: 'phone', address: '{}@s.whatsapp.net' }, personal: true }
});
