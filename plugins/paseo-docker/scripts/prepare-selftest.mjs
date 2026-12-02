/**
 * Mark the CommonJS test build.
 *
 * The plugin package is `"type": "module"`. `tsc -p tsconfig.test.json`
 * deliberately emits CommonJS (the server modules use extensionless relative
 * imports), so the compiled tree needs its own package marker or Node treats
 * every .js file as ESM and the tests fail before they run.
 */

import { writeFileSync } from 'node:fs'

writeFileSync('.selftest-build/package.json', '{"type":"commonjs"}\n')
