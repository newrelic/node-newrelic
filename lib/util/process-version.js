/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const semver = require('semver')

/**
 * Wrapper on top of the `semver` module that simplifies checking versions
 * against the Node.js runtime's current version.
 *
 * @type {ProcessVersion}
 */
module.exports = class ProcessVersion {
  #logger

  constructor({ logger } = {}) {
    this.#logger = logger?.child({ component: 'util-process-version' }) ??
      require('../logger.js').child({ component: 'util-process-version' })
  }

  /**
   * Safely checks if the process version is a pre-release version.
   *
   * @returns {boolean} True if the process version is pre-release,
   * false otherwise.
   */
  prerelease() {
    try {
      return semver.prerelease(process.version) !== null
    } catch (error) {
      this.#logger.warn(error, 'Bad process version for pre-release check.')
      return false
    }
  }

  /**
   * Safely checks if the process version satisfies the given semver range.
   *
   * @param {string} check The semantic version range to check.
   *
   * @returns {boolean} True if the process version satisfies the given version
   * false otherwise.
   */
  satisfies(check) {
    try {
      return semver.satisfies(process.version, check)
    } catch (error) {
      this.#logger.warn(error, 'Bad process version for satisfies check.')
      return false
    }
  }
}
