export default {
	description: 'Read sales orders.',
	grants: { orders: { queries: { default: {} } } }
} as const;
