/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// This script is the entrypoint for the New Relic agent. It is a light
// wrapper over the real bootstrapping script. This is done in an effort to
// facilitate easier testing of the bootstrap process. Primarily, we want
// to be able to inject dependencies, which is difficult to do with bootstrap
// scripts.

// We are capturing the process lifetime as early as possible in our startup
// process so that we can calculate bootstrap metrics as accurately as
// possible.
const timeBeforeBootstrapStart = process.uptime()
module.exports = require('./bootstrap.js').loadAgent(timeBeforeBootstrapStart)
