// Exhaustive formal verification of colocated fuselage-cli kernel specifications (`src/**/*.verify.tla.ts`).
import { describePlatformTlaSpecs } from '../src/verify/index.ts';

describePlatformTlaSpecs({
	label: 'Fuselage-CLI',
	testFileUrl: import.meta.url,
	minSpecs: 9
});
