/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const common = require('../../../lib/utilization/common')
const helper = require('../../lib/agent_helper')

const METADATA_IP = '169.254.169.254'

const vendors = [
  {
    name: 'aws',
    mod: '../../../lib/utilization/aws-info',
    config: 'detect_aws',
    method: 'PUT',
    path: '/latest/api/token'
  },
  {
    name: 'azure',
    mod: '../../../lib/utilization/azure-info',
    config: 'detect_azure',
    path: '/metadata/instance/compute?api-version=2017-03-01',
    headers: { Metadata: 'true' }
  },
  {
    name: 'gcp',
    mod: '../../../lib/utilization/gcp-info',
    config: 'detect_gcp',
    path: '/computeMetadata/v1/instance/?recursive=true',
    headers: { 'Metadata-Flavor': 'Google' }
  }
]

test('metadata endpoint constant', () => {
  assert.equal(common.METADATA_IP, METADATA_IP)
})

for (const vendor of vendors) {
  test(`${vendor.name} requests the metadata service at the expected host`, async (t) => {
    const fetchInfo = require(vendor.mod)
    const agent = helper.loadMockedAgent({ utilization: { [vendor.config]: true } })
    t.after(() => {
      fetchInfo.clearCache()
      helper.unloadAgent(agent)
    })

    const resolveSpy = t.mock.method(common, 'resolveMetadataHost')
    const sent = []
    t.mock.method(common, 'request', (opts, _agent, cb) => {
      sent.push(opts)
      setImmediate(cb, new Error('stubbed'))
    })

    await new Promise((resolve) => fetchInfo(agent, () => resolve()))

    assert.equal(resolveSpy.mock.callCount(), 1)
    assert.equal(resolveSpy.mock.calls[0].arguments[0], METADATA_IP)
    assert.equal(sent[0].host, METADATA_IP)
    assert.equal(sent[0].path, vendor.path)
    if (vendor.method) {
      assert.equal(sent[0].method, vendor.method)
    }
    for (const [key, value] of Object.entries(vendor.headers ?? {})) {
      assert.equal(sent[0].headers[key], value)
    }
  })
}

test('gcp preserves 64-bit instance ids exactly', async (t) => {
  const fetchInfo = require('../../../lib/utilization/gcp-info')
  const agent = helper.loadMockedAgent({ utilization: { detect_gcp: true } })
  t.after(() => {
    fetchInfo.clearCache()
    helper.unloadAgent(agent)
  })

  const body = '{"id":4278491838723452345,"zone":"projects/1/zones/us-east1-b",' +
    '"machineType":"projects/1/machineTypes/n1","name":"vm"}'
  t.mock.method(common, 'request', (opts, _agent, cb) => setImmediate(cb, null, body))

  const result = await new Promise((resolve, reject) => {
    fetchInfo(agent, (err, res) => (err ? reject(err) : resolve(res)))
  })
  assert.equal(result.id, '4278491838723452345')
})
