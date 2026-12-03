/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

/**
 * Escapes a string for use inside a regular expression.
 *
 * @param {string} value The raw string.
 * @returns {string} The escaped string.
 */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Builds the textual checks for an Orchestrion function query. These are
 * heuristics: they confirm the target identifier is present in the target
 * file in a form Orchestrion could match, not that the AST query matches.
 *
 * @param {object} query The `functionQuery` from a subscriber config.
 * @returns {Array<{ label: string, regex: RegExp }>} The checks; all must pass.
 */
function queryChecks(query = {}) {
  const checks = []
  const fnExpr = '(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[\\w$]+\\s*=>)'
  if (query.functionName) {
    const n = escapeRegExp(query.functionName)
    checks.push({ label: `function ${query.functionName}`, regex: new RegExp(`function\\s*\\*?\\s*${n}\\s*\\(`) })
  }
  if (query.expressionName) {
    const n = escapeRegExp(query.expressionName)
    checks.push({
      label: `expression ${query.expressionName} = function`,
      regex: new RegExp(`\\b${n}\\s*[:=]\\s*${fnExpr}`)
    })
  }
  if (query.className) {
    const n = escapeRegExp(query.className)
    checks.push({ label: `class ${query.className}`, regex: new RegExp(`\\bclass\\s+${n}\\b|\\b${n}\\b`) })
  }
  if (query.methodName) {
    const n = escapeRegExp(query.methodName)
    checks.push({ label: `method ${query.methodName}`, regex: new RegExp(`\\b${n}\\b`) })
  }
  if (query.privateMethodName) {
    const n = escapeRegExp(query.privateMethodName.replace(/^#/, ''))
    checks.push({ label: `private method #${n}`, regex: new RegExp(`#${n}\\b`) })
  }
  return checks
}

/**
 * Downloads and extracts a package tarball. The contents are only read as
 * text; nothing from the package is executed.
 *
 * @param {string} url The tarball URL from the npm registry.
 * @param {string} dir An empty scratch directory to extract into.
 * @returns {Promise<string>} The extracted package directory.
 */
async function extractTarball(url, dir) {
  if (!/^https:\/\//.test(url ?? '')) {
    throw new Error(`Unexpected tarball URL: ${url}`)
  }
  const res = await fetch(url)
  if (!res.ok) {
    throw new Error(`${url} returned ${res.status}`)
  }
  fs.mkdirSync(dir, { recursive: true })
  execFileSync('tar', ['-xz', '-C', dir, '--no-same-owner'], { input: Buffer.from(await res.arrayBuffer()) })
  // Most tarballs use `package/`, a few use another top-level directory.
  return path.join(dir, fs.readdirSync(dir)[0])
}

/**
 * Checks whether a published version contains at least one file and function
 * an instrumentation targets, i.e. whether Orchestrion could patch it and
 * therefore whether the SubscriberUsed metric can actually be recorded.
 *
 * @param {object} opts Options.
 * @param {string} opts.url The version's tarball URL.
 * @param {string} opts.dir An empty scratch directory.
 * @param {object[]} opts.instrumentations Instrumentations `{ filePath, functionQuery }` that apply to this version.
 * @returns {Promise<{ ok: boolean, reason: string }>} The verdict.
 */
async function verifyVersion({ url, dir, instrumentations }) {
  const pkgDir = await extractTarball(url, dir)
  const failures = []
  for (const inst of instrumentations) {
    const file = path.join(pkgDir, inst.filePath ?? '')
    if (!inst.filePath || !fs.existsSync(file)) {
      failures.push(`${inst.filePath} missing`)
      continue
    }
    const source = fs.readFileSync(file, 'utf8')
    const missing = queryChecks(inst.functionQuery).filter((c) => !c.regex.test(source))
    if (missing.length === 0) {
      return { ok: true, reason: `${inst.filePath} has ${queryChecks(inst.functionQuery).map((c) => c.label).join(', ') || 'the target'}` }
    }
    failures.push(`${inst.filePath} has no ${missing.map((c) => c.label).join(', ')}`)
  }
  return { ok: false, reason: [...new Set(failures)].join('; ') }
}

module.exports = { verifyVersion }
