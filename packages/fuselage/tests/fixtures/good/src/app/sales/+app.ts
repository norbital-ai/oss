import { app } from '../../../../../../src/index.ts';

export default app({
	title: 'Sales',
	description: 'Orders',
	icon: 'cart',
	policies: ['sales_rep'],
	pages: { board: { title: 'Board' }, list: { title: 'List' } }
});
