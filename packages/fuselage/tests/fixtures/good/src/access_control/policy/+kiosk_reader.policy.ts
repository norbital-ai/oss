export default {
	audience: 'member',
	description: 'Read the order summary on the kiosk.',
	grants: { orders: { queries: { default: {} } } }
} as const;
