import { integration } from '../../../decl/runtime/integration.ts';

export default integration('personal_email', {
	description: 'Your own mailbox: its threads sync for you. It never sends.',
	scope: 'personal',
	driver: 'email'
});
