import { integration } from '../../../decl/runtime/integration.ts';

export default integration('email', {
	description: 'Email: a workspace mailbox, its threads in and out.',
	driver: 'email'
});
