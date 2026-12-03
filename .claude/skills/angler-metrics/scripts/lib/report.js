/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

/**
 * Formats an entry as its metric name without the prefix, in backticks.
 *
 * @param {{ name: string }} item The entry.
 * @param {string} prefix The prefix to remove.
 * @returns {string} The formatted name.
 */
function short(item, prefix) {
  return '`' + item.name.slice(prefix.length) + '`'
}

/**
 * Renders a list of entries with their reasons as markdown bullets.
 *
 * @param {Array<{ name: string, why: string }>} items The entries.
 * @param {string} prefix The metric prefix.
 * @returns {string[]} The markdown lines.
 */
function bullets(items, prefix) {
  return items.map((item) => `- ${short(item, prefix)} — ${item.why}`)
}

/**
 * Renders the Angler PR title.
 *
 * @param {string} version The agent version, without a leading `v`.
 * @returns {string} The title.
 */
function prTitle(version) {
  return `Updates Node.js agent Angler metrics to be current as of version ${version}`
}

/**
 * Renders the Angler PR description.
 *
 * @param {object} result The subscribers result.
 * @param {string} version The agent version, without a leading `v`.
 * @returns {string} Markdown for the PR body.
 */
function renderPrBody(result, version) {
  return [
    `Updates the Node.js agent metrics in Angler to be current as of Node.js agent v${version}.`,
    '',
    'Generated from the agent release tags by the `angler-metrics` skill in `newrelic/node-newrelic`.',
    '',
    '### `SubscriberUsed`',
    '',
    `**Added** (${result.added.length})`,
    '',
    ...bullets(result.added, result.prefix),
    '',
    '🤖 Generated with [Claude Code](https://claude.com/claude-code)'
  ].join('\n')
}

/**
 * Renders notes for the Node.js agent maintainer that are not part of the PR.
 *
 * @param {object} result The subscribers result.
 * @param {string} version The agent version, without a leading `v`.
 * @returns {string} Markdown notes, or an empty string when there are none.
 */
function renderNotes(result, version) {
  const out = []
  if (result.keptOlder.length) {
    const names = result.keptOlder.map((item) => short(item, result.prefix))
    out.push(`No longer supported by v${version}, but kept because older agents emit them: ${names.join(', ')}.`, '')
  }
  if (result.heldBack.length) {
    out.push(`**Held back** (${result.heldBack.length})`, '', ...bullets(result.heldBack, result.prefix), '')
  }
  out.push(...result.warnings.map((w) => `- Note: ${w}`))
  return out.join('\n').trim()
}

module.exports = { prTitle, renderNotes, renderPrBody }
