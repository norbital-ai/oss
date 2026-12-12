import { test } from '@effect/vitest';

/** The image owns the parser versions. Missing tools in that job must fail their checks. */
export const parser = test.runIf(process.env['CONVERT_TEST_PARSERS'] === '1');
