import { integration } from '../../../decl/runtime/integration.ts';

export default integration('email', {
	description: 'Connect a shared mailbox to receive and send email threads.',
	driver: 'email'
});
