/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const dc = require('node:diagnostics_channel')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const resolvePackageVersion = require('#agentlib/subscribers/resolve-package-version.js')

const nrPkg = require('../../../../package.json')
const Foo = require('./fixtures/foo/index.js')
const Bar = require('./fixtures/foo/lib/bar.js')
const Baz = require('./fixtures/baz/index.js')

test.beforeEach((ctx) => {
  ctx.nr = {
    logs: {
      warn: [],
      trace: []
    }
  }
  ctx.nr.logger = {
    warn(...args) {
      ctx.nr.logs.warn.push(args)
    },
    trace(...args) {
      ctx.nr.logs.trace.push(args)
    }
  }
})

test('logs if module cannot be found', (t) => {
  const result = resolvePackageVersion('foo', t.nr)
  t.assert.equal(result, 'unknown')
  t.assert.deepStrictEqual(t.nr.logs.warn, [
    [
      { moduleSpecifier: 'foo' },
      'Could not resolve module path. Possibly a built-in or Node.js bundled module.'
    ]
  ])
})

test('iterates up the tree to the package.json', (t) => {
  t.plan(2)

  t.after(() => {
    dc.unsubscribe('bar.test', handler)
  })

  dc.subscribe('bar.test', handler)
  const bar = new Bar()
  bar.bar()

  function handler() {
    const result = resolvePackageVersion('foo', t.nr)
    t.assert.equal(result, '1.0.0')
    t.assert.deepStrictEqual(t.nr.logs.trace, [
      [
        { moduleSpecifier: 'foo', version: '1.0.0' },
        'Resolved package version.'
      ]
    ])
  }
})

test('stops looking after reaching app root', (t) => {
  t.plan(2)

  t.after(() => {
    dc.unsubscribe('baz.test', handler)
  })

  dc.subscribe('baz.test', handler)
  const baz = new Baz()
  baz.baz()

  function handler() {
    const result = resolvePackageVersion('baz', t.nr)
    t.assert.equal(result, nrPkg.version)
    t.assert.deepStrictEqual(t.nr.logs.trace, [
      [
        { moduleSpecifier: 'baz', version: nrPkg.version },
        'Resolved package version.'
      ]
    ])
  }
})

test('returns unknown if app root does not have manifest', (t) => {
  const result = spawnSync(
    process.execPath,
    [
      './app_root.js'
    ],
    {
      cwd: path.join(__dirname, 'fixtures')
    }
  )
  t.assert.equal(result.stdout.toString(), 'unknown\n')
})

test('returns unknown when traversal reaches the filesystem root', (t) => {
  const resolverPath = require.resolve(
    '#agentlib/subscribers/resolve-package-version.js'
  )
  const publisherPath = path.join(
    path.parse(__dirname).root,
    '__newrelic_missing_package__',
    'index.js'
  )
  const script = `
    const resolvePackageVersion = require(process.argv[1])
    const stack = ['frame', '    at publisher (' + process.argv[2] + ':1:1)']
    console.log(resolvePackageVersion('missing', {
      logger: { warn() {}, trace() {} },
      getStack: () => stack
    }))
  `
  const timeout = 5000
  const result = spawnSync(process.execPath, ['-e', script, resolverPath, publisherPath], {
    encoding: 'utf8',
    timeout
  })

  // `spawnSync` kills the child with SIGTERM on timeout, leaving `status`
  // null and `stderr` empty. Check the signal first so a hang is reported as
  // such rather than as an opaque status mismatch.
  t.assert.equal(
    result.signal,
    null,
    `resolver did not terminate within ${timeout}ms (${result.error?.code})`
  )
  t.assert.equal(result.status, 0, result.stderr)
  t.assert.equal(result.stdout, 'unknown\n')
})

// Simulates a stack where the diagnostics channel event was published from a
// Node.js bundled module (e.g. modern Node's internal undici), so the publisher
// frame is a `node:internal` path rather than a real filesystem path.
const bundledPublisherStack = () => [
  '    at Channel.publish (node:diagnostics_channel:186:9)',
  '    at new Request (node:internal/deps/undici/undici:2914:27)'
]

test('resolves userland package when published from a Node.js bundled module', (t) => {
  const result = resolvePackageVersion('semver', {
    ...t.nr,
    getStack: bundledPublisherStack
  })
  t.assert.equal(result, require('semver/package.json').version)
  t.assert.deepStrictEqual(t.nr.logs.warn, [])
})

/**
 * Creates a temporary directory with the given packages installed in its
 * `node_modules`. The directory is removed when the test ends.
 *
 * @param {object} t The test context.
 * @param {object} [packages] Map of package name to package manifest.
 * @returns {string} The directory path.
 */
function makeAppRoot(t, packages = {}) {
  const appRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-resolve-version-'))
  t.after(() => {
    fs.rmSync(appRoot, { recursive: true, force: true })
  })
  for (const [name, manifest] of Object.entries(packages)) {
    const pkgDir = path.join(appRoot, 'node_modules', name)
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, ...manifest }))
  }
  return appRoot
}

/**
 * Writes an entry script into `entryDir` that resolves a package version as
 * if published from a Node.js bundled module, then runs it from `cwd`.
 *
 * @param {object} params Function parameters.
 * @param {string} params.entryDir Directory to write the entry script into.
 * @param {string} params.cwd Working directory to run the entry script from.
 * @param {string} [params.specifier] The package to resolve the version of.
 * @returns {object} The resolved version and the warnings that were logged.
 */
function runEntry({ entryDir, cwd, specifier = 'semver' }) {
  const resolverPath = require.resolve('#agentlib/subscribers/resolve-package-version.js')
  const entry = path.join(entryDir, 'index.js')
  fs.writeFileSync(entry, `
    const resolvePackageVersion = require(${JSON.stringify(resolverPath)})
    const stack = [
      '    at Channel.publish (node:diagnostics_channel:186:9)',
      '    at new Request (node:internal/deps/undici/undici:2914:27)'
    ]
    const warn = []
    const version = resolvePackageVersion(${JSON.stringify(specifier)}, {
      logger: { warn(...args) { warn.push(args) }, trace() {} },
      getStack: () => stack
    })
    console.log(JSON.stringify({ version, warn }))
  `)
  const result = spawnSync(process.execPath, [entry], { cwd, encoding: 'utf8' })
  if (result.status !== 0) {
    throw Error(`entry script failed: ${result.stderr}`)
  }
  return JSON.parse(result.stdout)
}

test('resolves the app copy from the entry point directory over cwd and the agent copy', (t) => {
  // The agent has its own `semver` install, and the process is started from
  // a directory with yet another copy. The entry point's copy must win.
  const appRoot = makeAppRoot(t, { semver: { version: '99.0.0' } })
  const otherCwd = makeAppRoot(t, { semver: { version: '98.0.0' } })
  const { version } = runEntry({ entryDir: appRoot, cwd: otherCwd })
  t.assert.equal(version, '99.0.0')
  t.assert.notEqual(require('semver/package.json').version, '99.0.0')
})

test('falls back to cwd when the entry point directory has no app copy', (t) => {
  const entryDir = makeAppRoot(t)
  const appRoot = makeAppRoot(t, { semver: { version: '99.0.0' } })
  const { version } = runEntry({ entryDir, cwd: appRoot })
  t.assert.equal(version, '99.0.0')
})

test('resolves a package whose exports do not expose its manifest', (t) => {
  const appRoot = makeAppRoot(t, {
    semver: { version: '99.0.0', exports: { '.': './index.js' } }
  })
  const { version, warn } = runEntry({ entryDir: appRoot, cwd: appRoot })
  t.assert.equal(version, '99.0.0')
  t.assert.deepStrictEqual(warn, [])
})

test('resolves the Node.js bundled undici version when undici is not installed', (t) => {
  // Simulate an app that only uses the global `fetch`: neither the entry
  // point directory nor cwd has an undici install.
  const appRoot = makeAppRoot(t)
  const { version, warn } = runEntry({ entryDir: appRoot, cwd: appRoot, specifier: 'undici' })
  t.assert.equal(version, process.versions.undici)
  t.assert.deepStrictEqual(warn, [
    [
      { moduleSpecifier: 'undici' },
      'Could not resolve module path. Possibly a built-in or Node.js bundled module.'
    ]
  ])
})

test('returns unknown when bundled module has no userland install', (t) => {
  const result = resolvePackageVersion('not-a-real-package', {
    ...t.nr,
    getStack: bundledPublisherStack
  })
  t.assert.equal(result, 'unknown')
  t.assert.deepStrictEqual(t.nr.logs.warn, [
    [
      { moduleSpecifier: 'not-a-real-package' },
      'Could not resolve module path. Possibly a built-in or Node.js bundled module.'
    ]
  ])
})

test('returns version', (t) => {
  t.plan(2)

  t.after(() => {
    dc.unsubscribe('foo.test', handler)
  })

  dc.subscribe('foo.test', handler)
  const foo = new Foo()
  foo.foo()

  // eslint-disable-next-line sonarjs/no-identical-functions
  function handler() {
    const result = resolvePackageVersion('foo', t.nr)
    t.assert.equal(result, '1.0.0')
    t.assert.deepStrictEqual(t.nr.logs.trace, [
      [
        { moduleSpecifier: 'foo', version: '1.0.0' },
        'Resolved package version.'
      ]
    ])
  }
})
