/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const Module = require('node:module')
const path = require('node:path')
const defaultLogger = require('#agentlib/logger.js').child({
  component: 'resolve-module-version'
})

const dcFuncFrame = /^\s*at Channel\.publish/
const modPathReg = /at .+ \((.+):\d+:\d+\)/

module.exports = resolveModuleVersion

/**
 * Captures the current call stack, dropping frames up to and including the
 * `Channel.publish` frame so that the first returned frame belongs to the
 * module that published the diagnostics channel event.
 *
 * @returns {string[]} The remaining stack frames.
 */
function defaultGetStack() {
  const err = Error()
  const stack = err.stack.split('\n')
  do {
    stack.shift()
  } while (dcFuncFrame.test(stack[0]) === false && stack.length > 0)
  return stack
}

/**
 * Directories to start package manifest resolution from, in priority order:
 * the application entry point's directory, then the current working
 * directory. The entry point comes first because the process may have been
 * started from a directory other than the app root (e.g.
 * `cd / && node /srv/app/index.js`). `require.main` is not set for ESM entry
 * points, so `process.argv[1]` is used instead. A non-absolute `argv[1]` (e.g.
 * an argument passed to `node -e`) is not an entry point, so it is skipped.
 *
 * @returns {string[]} Absolute directory paths.
 */
function resolutionRoots() {
  const roots = []
  const entry = require.main?.filename ?? process.argv[1]
  if (typeof entry === 'string' && path.isAbsolute(entry)) {
    roots.push(path.dirname(entry))
  }
  roots.push(process.cwd())
  return roots
}

/**
 * Finds the application's copy of a package manifest, trying each of
 * `resolutionRoots` in order. `module.findPackageJSON` locates the manifest
 * even when the package's `exports` does not expose `./package.json`.
 *
 * @param {string} moduleSpecifier The bare package name to find.
 * @returns {string} The absolute path to the package manifest.
 * @throws {Error} When no root can resolve the package.
 */
function findAppManifest(moduleSpecifier) {
  let lastError
  for (const root of resolutionRoots()) {
    try {
      // `base` is the location of the module doing the lookup, so it must be
      // a file path: a bare directory path would be treated as a file in its
      // parent directory. The file does not need to exist.
      // `findPackageJSON` is marked experimental, but is available without a
      // flag or runtime warning on every supported Node.js version.
      // eslint-disable-next-line n/no-unsupported-features/node-builtins
      const manifestPath = Module.findPackageJSON(moduleSpecifier, path.join(root, 'noop.js'))
      if (manifestPath) {
        return manifestPath
      }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError ?? Error(`Could not find package manifest for ${moduleSpecifier}`)
}

/**
 * Given a module name, attempt to read the version string from its
 * associated package manifest. If the event was published by a module bundled
 * with Node.js (e.g. `undici`), the application's installed copy is used, or,
 * for undici when there is none, `process.versions.undici`. If no
 * version can be determined, the string "unknown" will be returned.
 *
 * This version resolver assumes that it will be invoked through our
 * diagnostics channel subscriber instrumentations. That is, it expects the
 * call tree to be similar to:
 *
 * 1. some-module.function()
 * 2. diagnostics_channel.publish()
 * 3. subscriber.handler()
 *
 * @param {string} moduleSpecifier What would be passed to `resolve()`.
 * @param {object} [deps] Optional dependencies.
 * @param {object} [deps.logger] Agent logger instance.
 * @param {Function} [deps.getStack] Returns the current call stack as an array
 * of frame strings. Exposed for testing so a synthetic publisher frame can be
 * supplied.
 *
 * @returns {string} The version string from the package manifest or "unknown".
 */
function resolveModuleVersion(
  moduleSpecifier,
  { logger = defaultLogger, getStack = defaultGetStack } = {}
) {
  let pkgPath
  // We'd prefer to use `require.resolve(moduleSpecifier)` here, but it gets
  // a bit confused when there are non-standard module directories in play.
  // Once we are able to refactor our "on require" metric recording to
  // utilize `module.registerHooks`, we should be able to eliminate this
  // slow algorithm.
  const stack = getStack()
  const matches = modPathReg.exec(stack[1])
  pkgPath = matches?.[1]

  // When the diagnostics channel event is published by a Node.js built-in or
  // bundled module (e.g. `node:internal/deps/undici/undici`), `pkgPath` is not
  // a real filesystem path, so the directory walk below cannot use it. This
  // happens on modern Node.js versions where userland `undici` reuses Node's
  // internally bundled undici channels. In that case, resolve the userland
  // package manifest directly to report the version the application installed.
  // The manifest is resolved from the application (see `findAppManifest`),
  // not from this file, so that a copy of the package installed alongside the
  // agent (e.g. undici pulled in by `@newrelic/security-agent`) is not
  // mistaken for the application's copy.
  // If the application did not install the package (e.g. it only uses the
  // global `fetch`), report the undici version Node.js bundles.
  if (!pkgPath || pkgPath.startsWith('node:')) {
    try {
      const { version } = require(findAppManifest(moduleSpecifier))
      logger.trace({ moduleSpecifier, version }, 'Resolved package version.')
      return version ?? 'unknown'
    } catch {
      logger.warn(
        { moduleSpecifier },
        'Could not resolve module path. Possibly a built-in or Node.js bundled module.'
      )
      // Apps that only use the global `fetch` have no undici install, so report
      // the undici version Node.js bundles.
      return (moduleSpecifier === 'undici' && process.versions.undici) || 'unknown'
    }
  }

  const cwd = process.cwd()
  let reachedCwd = false
  let pkg
  let base = path.dirname(pkgPath)
  do {
    try {
      pkgPath = path.join(base, 'package.json')
      pkg = require(pkgPath)
    } catch {
      const parent = path.dirname(base)
      if (parent === base) {
        // Reached the filesystem root without finding a manifest. Give up so
        // we never spin on a fixed point (e.g. `/` resolving to itself).
        pkg = {}
        continue
      }
      base = parent
      if (base === cwd) {
        reachedCwd = true
      } else if (reachedCwd === true) {
        // We reached the supposed app root, attempted to load a manifest
        // file in that location, and still couldn't find one. So we give up.
        pkg = {}
      }
    }
  } while (!pkg)

  const version = pkg.version ?? 'unknown'
  logger.trace({ moduleSpecifier, version }, 'Resolved package version.')
  return version
}
