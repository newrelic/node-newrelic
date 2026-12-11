/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

// @apollo/server 6+ is ESM-only, so it is only instrumented when the agent's
// ESM loader is registered. Reuse the CommonJS suite, but resolve packages
// from this suite's node_modules.
process.env.APOLLO_TEST_DIR = import.meta.dirname
await import('../apollo-federation/service-definition-and-healthcheck-filtering.test.js')
