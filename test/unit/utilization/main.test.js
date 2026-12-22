/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { describe, test } = require('node:test')
const assert = require('node:assert')

const helper = require('#testlib/agent_helper.js')
const { getVendors } = require('#agentlib/utilization/index.js')
const dockerInfo = require('#agentlib/utilization/docker-info.js')

describe('getVendors', () => {
  test.beforeEach(function (ctx) {
    ctx.nr = {}
    ctx.nr.agent = helper.loadMockedAgent()
    ctx.nr.agent.config.utilization = {
      detect_aws: true,
      detect_azure: true,
      detect_azurefunction: true,
      detect_gcp: true,
      detect_docker: true,
      detect_kubernetes: true,
      detect_pcf: true
    }
  })

  test.afterEach(function (ctx) {
    helper.unloadAgent(ctx.nr.agent)
  })

  test('calls all vendors', async (ctx) => {
    const { agent } = ctx.nr
    let awsCalled = false
    let azureCalled = false
    let azureFunctionCalled = false
    let gcpCalled = false
    let dockerCalled = false
    let ecsCalled = false
    let kubernetesCalled = false
    let pcfCalled = false

    const vendorDataFuncs = {
      aws (agentArg, cb) {
        awsCalled = true
        cb()
      },
      azure (agentArg, cb) {
        azureCalled = true
        cb()
      },
      azurefunction (agentArg, cb) {
        azureFunctionCalled = true
        cb()
      },
      docker (agentArg, cb) {
        dockerCalled = true
        cb()
      },
      ecs (agentArg, cb) {
        ecsCalled = true
        cb()
      },
      gcp (agentArg, cb) {
        gcpCalled = true
        cb()
      },
      kubernetes (agentArg, cb) {
        kubernetesCalled = true
        cb()
      },
      pcf (agentArg, cb) {
        pcfCalled = true
        cb()
      }
    }

    try {
      await getVendors(agent, { vendorDataFuncs })
    } catch (error) {
      assert.ifError(error)
    }
    assert.ok(awsCalled)
    assert.ok(azureCalled)
    assert.ok(azureFunctionCalled)
    assert.ok(gcpCalled)
    assert.ok(dockerCalled)
    assert.ok(ecsCalled)
    assert.ok(kubernetesCalled)
    assert.ok(pcfCalled)
  })

  test('returns multiple vendors if available', async (ctx) => {
    const { agent } = ctx.nr
    const vendorDataFuncs = {
      aws (agentArg, cb) {
        cb(null, 'aws info')
      },
      docker (agentArg, cb) {
        cb(null, 'docker info')
      }
    }

    let vendors
    try {
      vendors = await getVendors(agent, { vendorDataFuncs })
    } catch (error) {
      assert.ifError(error)
    }

    assert.equal(vendors.aws, 'aws info')
    assert.equal(vendors.docker, 'docker info')
  })

  test('logs messages for success case', async (t) => {
    const { agent } = t.nr
    const vendorDataFuncs = {
      aws (agentArg, cb) {
        cb(null, 'aws info')
      }
    }
    const logs = {
      error: [],
      info: [],
      trace: []
    }
    const logger = {
      error(...args) {
        logs.error.push(args)
      },
      info(...args) {
        logs.info.push(args)
      },
      trace(...args) {
        logs.trace.push(args)
      }
    }

    await getVendors(agent, { vendorDataFuncs, logger })
    assert.equal(logs.error.length, 0)
    assert.equal(logs.info.length, 1)
    assert.equal(logs.trace.length, 2)

    assert.deepStrictEqual(logs.info[0], [
      { utilization: 'aws', result: 'aws info' },
      'Information for vendor %s retrieved successfully.',
      'aws'
    ])
    assert.deepStrictEqual(logs.trace[0], [
      { utilization: 'aws' },
      'Detecting utilization info for vendor %s.',
      'aws'
    ])
    assert.deepStrictEqual(logs.trace[1], [
      { utilization: 'aws' },
      'Vendor %s finished.',
      'aws'
    ])
  })

  test('logs messages for error case', async (t) => {
    const { agent } = t.nr
    const vendorDataFuncs = {
      aws (agentArg, cb) {
        cb(Error('boom'))
      }
    }
    const logs = {
      error: [],
      info: [],
      trace: []
    }
    const logger = {
      error(...args) {
        logs.error.push(args)
      },
      info(...args) {
        logs.info.push(args)
      },
      trace(...args) {
        logs.trace.push(args)
      }
    }

    await getVendors(agent, { vendorDataFuncs, logger })
    assert.equal(logs.error.length, 1)
    assert.equal(logs.info.length, 0)
    assert.equal(logs.trace.length, 2)

    const [metadata, msg, vendor] = logs.error[0]
    assert.equal(msg, 'Failed to get information about vendor %s.')
    assert.equal(vendor, 'aws')
    assert.equal(metadata.utilization, 'aws')
    assert.equal(metadata.result, null)
    assert.match(metadata.error.message, /boom/)

    assert.deepStrictEqual(logs.trace[0], [
      { utilization: 'aws' },
      'Detecting utilization info for vendor %s.',
      'aws'
    ])
    assert.deepStrictEqual(logs.trace[1], [
      { utilization: 'aws' },
      'Vendor %s finished.',
      'aws'
    ])
  })

  test('logs message for null/undefined information result', async (t) => {
    const { agent } = t.nr
    const vendorDataFuncs = {
      aws (agentArg, cb) {
        cb(null, null)
      },
      foo (agentArg, cb) {
        cb(null)
      }
    }
    const logs = {
      error: [],
      info: [],
      trace: []
    }
    const logger = {
      error(...args) {
        logs.error.push(args)
      },
      info(...args) {
        logs.info.push(args)
      },
      trace(...args) {
        logs.trace.push(args)
      }
    }

    await getVendors(agent, { vendorDataFuncs, logger })
    assert.equal(logs.error.length, 0)
    assert.equal(logs.info.length, 0)
    assert.equal(logs.trace.length, 6)

    assert.equal(
      hasLog(logs.trace, [
        { utilization: 'aws' },
        'Detecting utilization info for vendor %s.',
        'aws'
      ]),
      true
    )
    assert.equal(
      hasLog(logs.trace, [
        { utilization: 'aws' },
        'No information returned for vendor %s.',
        'aws'
      ]),
      true
    )
    assert.equal(
      hasLog(logs.trace, [
        { utilization: 'aws' },
        'Vendor %s finished.',
        'aws'
      ]),
      true
    )

    assert.equal(
      hasLog(logs.trace, [
        { utilization: 'foo' },
        'Detecting utilization info for vendor %s.',
        'foo'
      ]),
      true
    )
    assert.equal(
      hasLog(logs.trace, [
        { utilization: 'foo' },
        'No information returned for vendor %s.',
        'foo'
      ]),
      true
    )
    assert.equal(
      hasLog(logs.trace, [
        { utilization: 'foo' },
        'Vendor %s finished.',
        'foo'
      ]),
      true
    )
  })

  describe('docker id on ECS awsvpc', () => {
    const PAUSE_ID = '34e406d3c206e1469c51a98c8fbe9cf487dad404898902abfba28d3514b48709'
    const APP_ID = '47c6f6bfab5fa88961154e82121c2ce8a5efb5a76e28cde00feff3355164bb99'

    function getDockerVendors(agent, { docker, ecs, logger }) {
      return getVendors(agent, {
        logger,
        vendorDataFuncs: {
          docker(agentArg, cb) {
            cb(null, docker)
          },
          ecs(agentArg, cb) {
            cb(null, ecs)
          }
        }
      })
    }

    test('uses ECS metadata DockerId when it differs from the file id', async (ctx) => {
      const { agent } = ctx.nr
      const docker = { id: PAUSE_ID }
      const vendors = await getDockerVendors(agent, { docker, ecs: { ecsDockerId: APP_ID } })

      assert.deepStrictEqual(vendors.docker, { id: APP_ID })
      assert.deepStrictEqual(vendors.ecs, { ecsDockerId: APP_ID })
      assert.deepStrictEqual(docker, { id: PAUSE_ID }, 'should not mutate the vendor result')
    })

    test('keeps docker id when ids are equal', async (ctx) => {
      const { agent } = ctx.nr
      const vendors = await getDockerVendors(agent, {
        docker: { id: APP_ID },
        ecs: { ecsDockerId: APP_ID }
      })
      assert.deepStrictEqual(vendors.docker, { id: APP_ID })
    })

    const keepCases = {
      'Fargate DockerId': '1e1698469422439ea356071e581e8545-2769485393',
      'uppercase hex DockerId': APP_ID.toUpperCase(),
      'short hex DockerId': APP_ID.slice(0, 63),
      'long hex DockerId': APP_ID + '0',
      'empty DockerId': '',
      'non-string DockerId': 12345,
      'one-element array holding a valid DockerId': [APP_ID]
    }
    for (const [name, ecsDockerId] of Object.entries(keepCases)) {
      test(`keeps file id for ${name}`, async (ctx) => {
        const { agent } = ctx.nr
        const vendors = await getDockerVendors(agent, { docker: { id: PAUSE_ID }, ecs: { ecsDockerId } })
        assert.deepStrictEqual(vendors.docker, { id: PAUSE_ID })
      })
    }

    test('logs which branch was selected', async (ctx) => {
      const { agent } = ctx.nr
      const traces = []
      const logger = { trace: (...args) => traces.push(args), info() {}, error() {} }

      await getDockerVendors(agent, { docker: { id: PAUSE_ID }, ecs: { ecsDockerId: APP_ID }, logger })
      assert.equal(hasLog(traces, [{ utilization: 'ecs' }, 'Using the ECS DockerId as the docker id.']), true)

      traces.length = 0
      await getDockerVendors(agent, { docker: { id: PAUSE_ID }, ecs: { ecsDockerId: 'not-hex' }, logger })
      assert.equal(
        hasLog(traces, [
          { utilization: 'ecs' },
          'ECS DockerId is not a 64-char lowercase hex id, keeping the docker id found on disk.'
        ]),
        true
      )
    })

    test('keeps file id when ECS info is missing', async (ctx) => {
      const { agent } = ctx.nr
      const vendors = await getDockerVendors(agent, { docker: { id: PAUSE_ID }, ecs: null })
      assert.deepStrictEqual(vendors.docker, { id: PAUSE_ID })
      assert.equal(vendors.ecs, undefined)
    })

    test('does not add docker info when the file id is missing', async (ctx) => {
      const { agent } = ctx.nr
      const vendors = await getDockerVendors(agent, { docker: null, ecs: { ecsDockerId: APP_ID } })
      assert.equal(vendors.docker, undefined)
      assert.deepStrictEqual(vendors.ecs, { ecsDockerId: APP_ID })
    })

    test('does not add docker info when docker detection is disabled', async (ctx) => {
      const { agent } = ctx.nr
      agent.config.utilization.detect_docker = false
      const vendors = await getVendors(agent, {
        vendorDataFuncs: {
          docker: dockerInfo.getVendorInfo,
          ecs(agentArg, cb) {
            cb(null, { ecsDockerId: APP_ID })
          }
        }
      })
      assert.equal(vendors.docker, undefined)
      assert.deepStrictEqual(vendors.ecs, { ecsDockerId: APP_ID })
    })
  })
})

function hasLog(logs, log) {
  return logs.find(
    (l) => {
      if (l[0].utilization !== log[0].utilization) return false
      return l[1] === log[1] && l[2] === log[2]
    }
  ) !== undefined
}
