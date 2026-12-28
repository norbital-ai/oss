import { integration } from '../../../decl/runtime/integration.ts';

export default integration('wechat', {
	description: 'Connect a WeChat official account and follower chats.',
	driver: { name: 'wechat', read: 'deliveries', conversation: { kind: 'chat', handle: null } }
});
