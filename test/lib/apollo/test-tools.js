/*
 * Copyright 2024 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// This file provides utility functions used to set up and teardown tests.

module.exports = {
  afterEach,
  getTestDir,
  loadModule,
  requireApolloServer,
  setupCoreTest,
  unloadModules
}

const fs = require('node:fs')
const path = require('node:path')

const helper = require('../agent_helper')
const setupErrorSchema = require('./error-setup')
const { getTypeDefs, getResolvers } = require('./data-definitions')

/**
 * Determines the versioned test directory that Apollo packages should be
 * resolved from. The ESM suites (e.g. `apollo-server-esm`) reuse the CommonJS
 * test files, and set `APOLLO_TEST_DIR` so that packages are resolved from
 * their own `node_modules` instead of the CommonJS suite's.
 *
 * @param {string} defaultDir The directory of the test file, i.e. `__dirname`.
 *
 * @returns {string} The directory to resolve Apollo packages from.
 */
function getTestDir(defaultDir) {
  return process.env.APOLLO_TEST_DIR ?? defaultDir
}

async function afterEach({ t, testDir }) {
  const { agent, server } = t.nr

  if (server) {
    await server.stop()
  }

  helper.unloadAgent(agent)
  unloadModules(testDir)
}

async function setupCoreTest({ t, testDir, agentConfig = {}, contextValue } = {}) {
  const agent = helper.instrumentMockedAgent(agentConfig)
  const apolloServerPkg = requireApolloServer(testDir)
  const { ApolloServer, gql, startStandaloneServer, graphql } = apolloServerPkg
  const schema = getTypeDefs(gql)
  const resolvers = getResolvers(graphql)
  const errorSchema = setupErrorSchema(apolloServerPkg, resolvers)

  const server = new ApolloServer({
    typeDefs: [schema, errorSchema],
    resolvers,
    allowBatchedHttpRequests: true
  })

  // When a test supplies a `contextValue`, expose it to every resolver as the
  // Apollo context (the resolver's third argument). It may be a plain value or
  // a function of the loaded `agent` (useful when the value needs the agent's
  // public API, which only exists after the agent is loaded). Resolvers that
  // don't read the context are unaffected.
  const listenOptions = { listen: { port: 0 } }
  if (contextValue !== undefined) {
    const resolved = typeof contextValue === 'function' ? contextValue(agent) : contextValue
    listenOptions.context = async () => resolved
  }

  const { url: serverUrl } = await startStandaloneServer(server, listenOptions)

  t.nr = {
    agent,
    server,
    serverUrl,
    apolloServerPkg,
    config: agent.config,
  }
}

/**
 * This function is utilized to require the appropriate Apollo server modules
 * for the version of Apollo server that is under test (versioned tests cover
 * multiple versions, and the package has changed names over time).
 *
 * @param {string} testDir The path to the versioned test directory, e.g.
 * the path to the `apollo-server` tests.
 *
 * @returns {object} {{ ApolloServer, gql, startStandaloneServer, graphql}}
 */
function requireApolloServer(testDir) {
  const gql = loadModule('graphql-tag', testDir)
  const { pkg: apolloServer, version } = loadModule('@apollo/server', testDir, true)
  const graphql = loadModule('graphql', testDir)

  const { startStandaloneServer } = loadModule('@apollo/server/standalone', testDir)
  return {
    ApolloServer: apolloServer.ApolloServer,
    apolloVersion: version,
    gql,
    startStandaloneServer,
    graphql
  }
}

/**
 * Require a module relative to the tests being run.
 *
 * @param {string} name The module to load.
 * @param {string} rootDir The path to the versioned test directory, e.g.
 * the path to the `apollo-server` tests.
 * @param {boolean} [getPkgVersion] If true, the version of the package will be obtained
 *
 * @returns {object} { pkg, version } or apollo package
 */
function loadModule(name, rootDir, getPkgVersion) {
  if (getPkgVersion === true) {
    const modulePath = path.join(rootDir, 'node_modules', name, 'package.json')
    const { version } = JSON.parse(fs.readFileSync(modulePath, 'utf8'))
    const pkg = require(require.resolve(name, { paths: [rootDir] }))
    return { pkg, version }
  }
  return require(require.resolve(name, { paths: [rootDir] }))
}

/**
 * Removes all Apollo server related modules from the require cache.
 *
 * @param {string} testDir The parent directory for the tests being run. This
 * is used to scope the algorithm to the correct `node_modules` directory.
 * Simply passing `__dirname` from the test suite should be sufficient.
 */
function unloadModules(testDir) {
  const modules = [
    'express',
    'body-parser',
    '@apollo/gateway',
    '@apollo/server',
    '@apollo/server/express4',
    '@apollo/server/standalone',
    '@apollo/subgraph'
  ]
  for (const mod of modules) {
    try {
      const found = require.resolve(mod, { paths: [testDir] })
      delete require.cache[found]
    } catch {}
  }
}
