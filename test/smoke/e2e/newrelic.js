/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

/**
 * New Relic agent configuration.
 *
 * See lib/config/schemas/ in the agent distribution for a more complete
 * description of configuration variables and their potential values.
 */
exports.config = {
  /**
   * Array of application names.
   */
  app_name: ['express smoke test'],
  /**
   * Your New Relic license key.
   */
  license_key: process.env.TEST_LICENSE,
  logging: {
    enabled: false
  },
  host: 'staging-collector.newrelic.com'
}
