import { sync } from '@norbital-ai/fuselage';

export default sync('notices', 'messages', {
	with: 'mail',
	read: function* () {
		return { rows: [] };
	}
});
