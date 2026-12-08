/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const hosts = new Set()

/**
 * Hosts the agent opens its own collector connections to, including the
 * redirect host the collector hands back and any proxy. The TLS inventory
 * skips them.
 */
module.exports = {
  add(host) {
    if (typeof host === 'string' && host !== '') {
      hosts.add(host)
    }
  },

  has(host) {
    return hosts.has(host)
  }
}
