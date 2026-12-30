export default {
	audience: 'member',
	description: 'Read sales orders.',
	grants: { orders: { queries: { default: {} } } }
} as const;
