/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { isNativeError } = require('node:util').types

/**
 * Simple method to check an object for Error-ness. It is a greatly simplified
 * implementation of the `es-shims` polyfill.
 *
 * @param {*} arg The object to check
 * @returns {boolean} True if the input object is an instance of `Error`.
 *
 * @see https://github.com/es-shims/Error.isError/blob/5fc87af3e72cec91df4bca544b74c8cbc2ad7ecc/implementation.js
 */
module.exports = typeof Error.isError === 'function'
  // Node.js >= 24.3
  ? Error.isError
  // Node.js < 24.3
  : function isError(arg) {
    if (!arg || (typeof arg !== 'object' && typeof arg !== 'function')) {
      return false
    }

    return isNativeError(arg)
  }
