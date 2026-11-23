/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const semver = require('semver')
// Orchestrion's range matcher, so derived majors match what the agent patches.
const satisfies = require('semifies')

/**
 * Fetches a package's published versions and their tarball URLs from the
 * public npm registry.
 *
 * @param {string} pkg The npm package name.
 * @returns {Promise<{ versions: string[], tarball: function(string): string }>} The versions, and a lookup from version to tarball URL.
 */
async function fetchPackage(pkg) {
  const res = await fetch(`https://registry.npmjs.org/${pkg.replace('/', '%2f')}`, {
    // The abbreviated document: versions and dist info only.
    headers: { accept: 'application/vnd.npm.install-v1+json' }
  })
  if (!res.ok) {
    throw new Error(`npm registry returned ${res.status} for ${pkg}`)
  }
  const doc = await res.json()
  return { versions: Object.keys(doc.versions), tarball: (version) => doc.versions[version]?.dist?.tarball }
}

/**
 * Computes which majors of a package satisfy at least one range. Prerelease
 * versions are ignored.
 *
 * @param {string[]} versions Published versions of the package.
 * @param {string[]} ranges Version ranges, as written in subscriber configs.
 * @returns {number[]} The sorted majors.
 */
function majorsSatisfying(versions, ranges) {
  const majors = new Set()
  for (const version of versions) {
    if (semver.valid(version) && !semver.prerelease(version) && ranges.some((range) => satisfies(version, range))) {
      majors.add(semver.major(version))
    }
  }
  return [...majors].sort((a, b) => a - b)
}

module.exports = { fetchPackage, majorsSatisfying, satisfies }
