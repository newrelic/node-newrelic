/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')

const SERIAL = '0x0abc'

/**
 * Creates certificates with the `openssl` CLI: a P-384 root and two leaves it
 * signs. `rsa` is RSA-3072 with a multi-RDN subject and serial `0x0abc`; `ec`
 * is P-384; `multi` is P-256 with a multi-valued RDN. Both are valid for `localhost` and `127.0.0.1`.
 *
 * @returns {object} The `dir` they were written to, the root certificate as
 * `ca`, and `rsa` and `ec`, each with `key` and `chain` (leaf then root) PEM.
 */
function generateCerts() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-tls-certs-'))
  // eslint-disable-next-line sonarjs/no-os-command-from-path
  const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8')

  fs.writeFileSync(path.join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n')

  run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-subj', '/O=Test Root/CN=Test Root CA', '-sha384', '-days', '2')

  const issue = (name, keyArgs, subject, serial) => {
    run('req', '-new', '-newkey', ...keyArgs, '-nodes', '-keyout', `${name}.key`, '-out', `${name}.csr`, '-subj', subject)
    run('x509', '-req', '-in', `${name}.csr`, '-CA', 'ca.crt', '-CAkey', 'ca.key', '-set_serial', serial, '-days', '2', '-sha384', '-extfile', 'ext.cnf', '-out', `${name}.crt`)
    return { key: read(`${name}.key`), chain: read(`${name}.crt`) + read('ca.crt') }
  }

  const rsa = issue('rsa', ['rsa:3072'], '/C=US/O=Acme, Inc./OU=Platform/CN=localhost', SERIAL)
  const ec = issue('ec', ['ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1'], '/CN=localhost', '0x1234')

  const multi = issue('multi', ['ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1'], '/C=US/OU=Dept+CN=localhost', '0x5678')

  return { dir, ca: read('ca.crt'), rsa, ec, multi }
}

/**
 * Starts an HTTPS server on an ephemeral port that answers every request with
 * `ok`.
 *
 * @param {object} cert One of the `rsa` or `ec` entries from `generateCerts`.
 * @returns {Promise<object>} Resolves to `{ server, port }`.
 */
async function startTlsServer(cert) {
  const server = https.createServer({ key: cert.key, cert: cert.chain }, (req, res) => res.end('ok'))
  server.unref()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

module.exports = { generateCerts, startTlsServer }
