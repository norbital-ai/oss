import { integration } from '../../../decl/runtime/integration.ts';

export default integration('personal_email', {
	description: 'Sync your personal mailbox read-only for your own use.',
	scope: 'personal',
	driver: 'email'
});
