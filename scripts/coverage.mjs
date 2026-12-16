#!/usr/bin/env node
/**
 * Source coverage gate.
 *
 * `--test-coverage-include-all` includes source files that were never loaded,
 * which is what makes the gate cover the client half instead of only the modules
 * the suites happen to import. It requires Node.js 26+, which is the minimum
 * supported by this package; there is no loaded-file fallback any more.
 *
 * The measured set is the `.ts` sources under `src/`. `src/client/index.tsx`
 * is deliberately out
 * of scope: it wires the client plugin (panel, sidebar entries, styles) and its
 * contract is covered by the bundle test in `test/client/static.test.ts`; the
 * include glob above is `.ts`-only. Keep it and this comment in sync.
 */
import { spawnSync } from 'node:child_process'

const args = [
  '--import', 'tsx',
  '--experimental-test-coverage',
  '--test-coverage-include=src/**/*.ts',
  '--test-coverage-exclude=src/**/*.d.ts',
  '--test-coverage-include-all',
  '--test-coverage-lines=80',
  '--test-coverage-branches=72',
  '--test-coverage-functions=77',
  '--test',
  'test/core/*.test.ts',
  'test/transport/*.test.ts',
  'test/host/*.test.ts',
  'test/client/*.test.ts',
]

const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
if (result.error !== undefined) {
  console.error(`[coverage] failed to start the test runner: ${result.error.message}`)
  process.exit(1)
}
if (result.signal !== null && result.signal !== undefined) {
  console.error(`[coverage] test runner terminated by ${result.signal}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
