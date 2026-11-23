/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const semver = require('semver')

// The node-newrelic checkout this skill lives in.
const REPO = path.resolve(__dirname, '..', '..', '..', '..', '..')
const RELEASE_TAG = /^v\d+\.\d+\.\d+$/
// The release that first recorded SubscriberUsed metrics (#3626).
const FLOOR = 'v13.10.0'

/**
 * Lists the release tags (`vX.Y.Z` only) from v13.10.0 on, oldest first.
 *
 * @returns {string[]} The sorted release tags.
 */
function releaseTags() {
  return execFileSync('git', ['-C', REPO, 'tag', '--list', 'v*'])
    .toString('utf8')
    .split('\n')
    .filter((t) => RELEASE_TAG.test(t) && semver.gte(t, FLOOR))
    .sort(semver.compare)
}

/**
 * Selects the tags to read: the newest release only, or every release from
 * `since` on.
 *
 * @param {string} [since] The oldest version to include, e.g. `13.10.0`.
 * @returns {string[]} The selected tags, oldest first.
 */
function selectTags(since) {
  const tags = releaseTags()
  if (tags.length === 0) {
    throw new Error(`No release tags from ${FLOOR} on. Fetch them from newrelic/node-newrelic first.`)
  }
  if (!since) {
    return [tags.at(-1)]
  }
  const from = semver.valid(semver.coerce(since))
  if (!from || semver.lt(from, FLOOR)) {
    throw new Error(`--since must be a version from ${FLOOR.slice(1)} on (SubscriberUsed was added in ${FLOOR})`)
  }
  return tags.filter((t) => semver.gte(t, from))
}

/**
 * Finds the subscriber implementation file for a config `path` entry.
 *
 * @param {string} dir The extracted tag.
 * @param {string} subscriberPath The `path` value from a subscriber config, e.g. `./undici`.
 * @returns {string|null} The file, or null if it cannot be found.
 */
function resolveSubscriberFile(dir, subscriberPath) {
  const base = path.join(dir, 'lib', 'subscribers', subscriberPath.replace(/^\.\//, ''))
  return [`${base}.js`, path.join(base, 'index.js')].find((f) => fs.existsSync(f)) ?? null
}

/**
 * Records what one subscriber config entry contributes to its package's facts.
 *
 * @param {string} dir The extracted tag.
 * @param {string} key The package key in `subscriber-configs.js`.
 * @param {object} entry One `{ path, instrumentations }` config entry.
 * @param {object} fact The package's facts, updated in place.
 */
function addEntryFacts(dir, key, entry, fact) {
  const subscriberPath = entry?.path ?? ''
  if (subscriberPath.startsWith('./core/')) {
    fact.core = true
    return
  }
  const instrumentations = entry?.instrumentations ?? []
  for (const inst of instrumentations) {
    const mod = inst?.module ?? {}
    if (mod.name !== key) {
      fact.notes.push(`${subscriberPath} instruments module "${mod.name}" under key "${key}"`)
    }
    if (typeof mod.versionRange === 'string') {
      fact.instrumentations.push({ versionRange: mod.versionRange, filePath: mod.filePath, functionQuery: inst.functionQuery ?? {} })
    }
  }
  if (instrumentations.length > 0) {
    return
  }
  // No Orchestrion instrumentations: a diagnostics_channel (DcBase)
  // subscriber records the metric unless it opts out; anything else is a
  // placeholder that never records it.
  const file = resolveSubscriberFile(dir, subscriberPath)
  const source = file ? fs.readFileSync(file, 'utf8') : ''
  if (/dc-base/.test(source) && !/skipUsageMetricRecording:\s*true/.test(source)) {
    fact.dc = true
  }
}

/**
 * Reads which subscriber packages a release can record SubscriberUsed
 * metrics for. The tag's `lib/` is extracted and its subscriber configs are
 * required as-is; they are plain data with no dependencies.
 *
 * @param {string} tag The release tag.
 * @param {string} workDir A scratch directory.
 * @returns {object} Package key to `{ instrumentations, ranges, dc, core, notes }`.
 */
function subscriberFacts(tag, workDir) {
  const dir = path.join(workDir, tag)
  fs.mkdirSync(dir, { recursive: true })
  const archive = execFileSync('git', ['-C', REPO, 'archive', tag, 'lib/subscriber-configs.js', 'lib/subscribers'], { maxBuffer: 256 * 1024 * 1024 })
  execFileSync('tar', ['-x', '-C', dir], { input: archive })

  const configs = require(path.join(dir, 'lib', 'subscriber-configs.js'))
  const facts = {}
  for (const [key, entries] of Object.entries(configs)) {
    const fact = { instrumentations: [], dc: false, core: false, notes: [] }
    for (const entry of Array.isArray(entries) ? entries : []) {
      addEntryFacts(dir, key, entry, fact)
    }
    fact.ranges = [...new Set(fact.instrumentations.map((i) => i.versionRange))]
    facts[key] = fact
  }
  return facts
}

module.exports = { selectTags, subscriberFacts }
