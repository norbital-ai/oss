import { app } from '../../../../../../../src/index.ts';

export default app({
	title: 'Kiosk',
	description: 'Clock in',
	icon: 'clock',
	policies: ['sales_rep'],
	pages: { clock: { title: 'Clock', portal: true } }
});
