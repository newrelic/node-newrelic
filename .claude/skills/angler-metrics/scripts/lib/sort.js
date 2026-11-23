/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

/**
 * Compares two strings by UTF-16 code unit, which for Angler's ASCII names is
 * plain ASCII order (so `@scope/pkg` sorts before lowercase names).
 *
 * @param {string} a The first string.
 * @param {string} b The second string.
 * @returns {number} A negative, zero, or positive number for sorting.
 */
function compareAscii(a, b) {
  if (a === b) {
    return 0
  }
  return a < b ? -1 : 1
}

/**
 * Compares package/major pairs: package name in ASCII order, the bare
 * package entry (major `null`) before its majors, then majors numerically.
 *
 * @param {{ pkg: string, major: number|null }} a The first entry.
 * @param {{ pkg: string, major: number|null }} b The second entry.
 * @returns {number} A negative, zero, or positive number for sorting.
 */
function comparePkgMajor(a, b) {
  const byPkg = compareAscii(a.pkg, b.pkg)
  if (byPkg !== 0) {
    return byPkg
  }
  if (a.major === b.major) {
    return 0
  }
  if (a.major === null) {
    return -1
  }
  if (b.major === null) {
    return 1
  }
  return a.major - b.major
}

/**
 * Splits `<pkg>[/<infix>]/<major>` into its parts. A trailing all-digit
 * segment is treated as the major.
 *
 * @param {string} rest The metric name with its family prefix removed.
 * @param {object} [opts] Options.
 * @param {string} [opts.infix] A segment that sits between the package and the major, e.g. `Version`.
 * @returns {{ pkg: string, major: number|null }} The parsed entry.
 */
function splitPkgMajor(rest, { infix } = {}) {
  const parts = rest.split('/')
  const last = parts.at(-1)
  if (parts.length > 1 && /^\d+$/.test(last)) {
    const before = parts.slice(0, -1)
    if (infix) {
      if (before.at(-1) === infix && before.length > 1) {
        return { pkg: before.slice(0, -1).join('/'), major: Number(last) }
      }
      return { pkg: rest, major: null }
    }
    return { pkg: before.join('/'), major: Number(last) }
  }
  return { pkg: rest, major: null }
}

module.exports = { comparePkgMajor, splitPkgMajor }
