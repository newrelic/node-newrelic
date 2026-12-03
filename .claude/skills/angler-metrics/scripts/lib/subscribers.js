/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const path = require('node:path')
const semver = require('semver')
const { subscriberFacts } = require('./agent')
const { fetchPackage, majorsSatisfying, satisfies } = require('./npm')
const { verifyVersion } = require('./tarball-check')
const { parseSection, readSection, replaceSection } = require('./sections')
const { comparePkgMajor, splitPkgMajor } = require('./sort')

const PREFIX = 'Supportability/Features/Instrumentation/SubscriberUsed/'
const HEADER = '// Node.js instrumented module metrics (i.e. through `node:diagnostics_channel`)'

/**
 * Builds the metric name for a package and optional major.
 *
 * @param {string} pkg The package name.
 * @param {number|null} major The major version, or null for the bare package entry.
 * @returns {string} The full metric name.
 */
function metricName(pkg, major) {
  return major === null ? `${PREFIX}${pkg}` : `${PREFIX}${pkg}/${major}`
}

/**
 * Works out, across the given tags, which majors each subscriber package
 * supports, and which tags (with which instrumentations) support each one.
 *
 * @param {string[]} tags Release tags, oldest first.
 * @param {object} deps Dependencies.
 * @param {Function} deps.getPackage Returns a package's `{ versions, tarball }`.
 * @param {string} deps.workDir A scratch directory.
 * @returns {Promise<{ packages: Map, notes: string[] }>} Per-package details and notes.
 */
async function derive(tags, { getPackage, workDir }) {
  const factsByTag = tags.map((tag) => [tag, subscriberFacts(tag, path.join(workDir, 'tags'))])
  const pkgsWithRanges = new Set(factsByTag.flatMap(([, facts]) => Object.keys(facts).filter((k) => facts[k].ranges.length)))
  const registry = new Map(await Promise.all([...pkgsWithRanges].map(async (pkg) => [pkg, await getPackage(pkg)])))

  const packages = new Map()
  const notes = new Set()
  for (const [tag, facts] of factsByTag) {
    for (const [pkg, fact] of Object.entries(facts)) {
      fact.notes.forEach((note) => notes.add(`${tag}: ${note}`))
      if (!fact.core && (fact.dc || fact.ranges.length > 0)) {
        addPackageFacts(packages, { pkg, tag, fact, registry: registry.get(pkg), latest: tag === tags.at(-1) })
      }
    }
  }
  return { packages, notes: [...notes] }
}

/**
 * Folds one tag's facts for a package into the per-package details.
 *
 * @param {Map} packages Per-package details, updated in place.
 * @param {object} args What to fold in.
 * @param {string} args.pkg The package name.
 * @param {string} args.tag The release tag.
 * @param {object} args.fact The package's facts at that tag.
 * @param {object} [args.registry] The package's `{ versions, tarball }`, if it has ranges.
 * @param {boolean} args.latest Whether this is the newest tag being read.
 */
function addPackageFacts(packages, { pkg, tag, fact, registry, latest }) {
  const info = packages.get(pkg) ?? { dc: false, firstTag: tag, majors: new Map(), latestMajors: [] }
  packages.set(pkg, info)
  info.dc ||= fact.dc
  info.registry ??= registry
  const majors = fact.ranges.length ? majorsSatisfying(registry.versions, fact.ranges) : []
  for (const major of majors) {
    info.majors.set(major, [...(info.majors.get(major) ?? []), { tag, instrumentations: fact.instrumentations }])
  }
  if (latest) {
    info.latestMajors = majors
  }
}

/**
 * Confirms a `<pkg>/<major>` entry is really emittable: at least one
 * instrumentation's target file and function must exist in the newest
 * published version of that major. Open-ended ranges otherwise
 * over-approximate; `q@2` is inside `>=1.3.0`, but there's nothing to patch.
 *
 * @param {string} pkg The package name.
 * @param {number} major The major to verify.
 * @param {object} info The package's details from `derive`.
 * @param {string} workDir A scratch directory.
 * @returns {Promise<{ ok: boolean, error?: boolean, reason: string }>} The verdict.
 */
async function verifyMajor(pkg, major, info, workDir) {
  const published = info.registry.versions.filter((v) => semver.valid(v) && !semver.prerelease(v) && semver.major(v) === major)
  const reasons = []
  const seen = new Set()
  // Newest supporting tag first; tags with identical instrumentations are checked once.
  for (const { tag, instrumentations } of [...info.majors.get(major)].reverse()) {
    const signature = JSON.stringify(instrumentations)
    if (seen.has(signature)) {
      continue
    }
    seen.add(signature)
    const candidates = published.filter((v) => instrumentations.some((i) => satisfies(v, i.versionRange)))
    if (candidates.length === 0) {
      continue
    }
    const version = semver.rsort(candidates)[0]
    const applicable = instrumentations.filter((i) => satisfies(version, i.versionRange))
    const dir = path.join(workDir, 'tarballs', `${pkg.replace('/', '__')}@${version}@${tag}`)
    try {
      const verdict = await verifyVersion({ url: info.registry.tarball(version), dir, instrumentations: applicable })
      if (verdict.ok) {
        return { ok: true, reason: `${pkg}@${version}` }
      }
      reasons.push(`${pkg}@${version} per ${tag}: ${verdict.reason}`)
    } catch (error) {
      return { ok: false, error: true, reason: `${pkg}@${version}: could not inspect the tarball (${error.message.split('\n')[0]})` }
    }
  }
  return { ok: false, reason: reasons.join('; ') || `no published ${pkg} ${major}.x satisfies the ranges` }
}

/**
 * Decides whether a derived entry that Angler doesn't list yet is added.
 *
 * @param {string} pkg The package name.
 * @param {number|null} major The major, or null for the bare package entry.
 * @param {object} info The package's details from `derive`.
 * @param {object} opts Options.
 * @param {boolean} opts.verify Whether to check tarballs.
 * @param {string} opts.workDir A scratch directory.
 * @returns {Promise<{ add: boolean, why: string }>} The decision and its reason.
 */
async function decide(pkg, major, info, { verify, workDir }) {
  if (major === null) {
    return { add: true, why: `has a subscriber in ${info.firstTag}` }
  }
  const why = `supported by ${info.majors.get(major)[0].tag}`
  if (!verify) {
    return { add: true, why }
  }
  const verdict = await verifyMajor(pkg, major, info, workDir)
  if (verdict.error) {
    return { add: false, why: `not added, could not verify (re-run to retry): ${verdict.reason}` }
  }
  if (!verdict.ok) {
    return { add: false, why: `not added, nothing for Orchestrion to patch: ${verdict.reason}` }
  }
  return { add: true, why: `${why}; verified in ${verdict.reason}` }
}

/**
 * Renders the section body: sorted entries, with each package's comments
 * kept directly above its first line.
 *
 * @param {Array<{ pkg: string, major: number|null }>} entries Every entry to list.
 * @param {object} parsed The parsed existing section.
 * @param {Map<string, string[]>} commentsByPkg Existing comments keyed by the package they precede.
 * @returns {string[]} The body lines.
 */
function renderSection(entries, parsed, commentsByPkg) {
  const lines = []
  const emitted = new Set()
  for (const entry of entries.sort(comparePkgMajor)) {
    if (!emitted.has(entry.pkg) && commentsByPkg.has(entry.pkg)) {
      lines.push(...commentsByPkg.get(entry.pkg))
      emitted.add(entry.pkg)
    }
    lines.push(metricName(entry.pkg, entry.major))
  }
  return [...lines, ...parsed.trailingComments, ...parsed.foreign]
}

/**
 * Adds the SubscriberUsed entries the given releases can emit to the Angler
 * file. Existing entries are never removed: older agents may still emit them.
 *
 * @param {string} text The current Angler file.
 * @param {object} opts Options.
 * @param {string[]} opts.tags Release tags to read, oldest first.
 * @param {string} opts.workDir A scratch directory.
 * @param {boolean} [opts.verify] Whether to check tarballs before adding a major.
 * @param {Function} [opts.getPackage] Returns a package's `{ versions, tarball }`; defaults to the npm registry.
 * @returns {Promise<{ text: string, result: object }>} The updated file and a summary of the changes.
 */
async function run(text, { tags, workDir, verify = true, getPackage = fetchPackage }) {
  const { packages, notes } = await derive(tags, { getPackage, workDir })
  const parsed = parseSection(readSection(text, HEADER), PREFIX)
  const existing = new Map()
  const commentsByPkg = new Map()
  for (const entry of parsed.entries) {
    const parts = splitPkgMajor(entry.name.slice(PREFIX.length))
    existing.set(entry.name, parts)
    if (entry.comments.length) {
      commentsByPkg.set(parts.pkg, [...(commentsByPkg.get(parts.pkg) ?? []), ...entry.comments])
    }
  }

  const added = []
  const heldBack = []
  for (const [pkg, info] of packages) {
    for (const major of [null, ...info.majors.keys()]) {
      const name = metricName(pkg, major)
      if (existing.has(name)) {
        continue
      }
      const decision = await decide(pkg, major, info, { verify, workDir })
      ;(decision.add ? added : heldBack).push({ name, pkg, major, why: decision.why })
    }
  }

  // Majors the newest release no longer supports. diagnostics_channel
  // packages (undici) have no ranges to judge by, so they're left out.
  const keptOlder = [...existing]
    .filter(([, { pkg, major }]) => major !== null && !packages.get(pkg)?.dc && !packages.get(pkg)?.latestMajors.includes(major))
    .map(([name]) => { return { name } })

  const lines = renderSection([...existing.values(), ...added], parsed, commentsByPkg)
  const warnings = [...notes]
  if (parsed.invalid.length) {
    warnings.push(`Converted lines Angler would load as metric names into comments: ${parsed.invalid.join(', ')}`)
  }
  const byName = (a, b) => comparePkgMajor(splitPkgMajor(a.name.slice(PREFIX.length)), splitPkgMajor(b.name.slice(PREFIX.length)))
  return {
    text: replaceSection(text, HEADER, lines),
    result: { prefix: PREFIX, added: added.sort(byName), keptOlder: keptOlder.sort(byName), heldBack: heldBack.sort(byName), warnings }
  }
}

module.exports = { HEADER, PREFIX, run }
