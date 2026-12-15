/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'
// We don't need logging for this test.
process.env.NEW_RELIC_LOG_ENABLED = 'false'
require('../..') // require newrelic
process.exit(0)
