// Exhaustive formal verification of colocated host-api kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../../fuselage-cli/src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'Host-API',
	testFileUrl: import.meta.url,
	minSpecs: 13
});
