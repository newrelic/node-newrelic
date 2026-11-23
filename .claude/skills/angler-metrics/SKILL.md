---
name: angler-metrics
description: Update the Node.js agent's Supportability metric entries in Angler (agents/angler metric_names.txt on source.datanerd.us) from the agent's release tags, show the PR for review, and open the Angler PR once the user approves. Use after an agent release, or when asked to update Angler metrics. Currently covers SubscriberUsed.
---

# angler-metrics

Angler only watches metric names listed literally in `src/main/resources/metric_names.txt` in `agents/angler` (source.datanerd.us). This skill keeps the Node.js agent's SubscriberUsed entries there current.

The script decides the PR: which lines are added, the title, and the description. The same release tags and Angler `master` always give the same PR. Your job is the git and `gh` work around it, and never changing what the script produced.

Run every command from the root of the node-newrelic checkout. `A` below is `~/.cache/angler`.

## Steps

1. **Get the inputs current.**
   - Fetch the release tags from upstream (the checkout's remotes may be forks): `git fetch --quiet --tags https://github.com/newrelic/node-newrelic.git`
   - If `A` doesn't exist, clone Angler there: `gh repo clone source.datanerd.us/agents/angler ~/.cache/angler`. If `gh` isn't logged in, ask the user to run `gh auth login --hostname source.datanerd.us`.
   - Reset it to the latest `master`: `git -C ~/.cache/angler fetch --quiet origin master && git -C ~/.cache/angler checkout --quiet --force --detach FETCH_HEAD`

2. **Run the script.**

   ```sh
   node .claude/skills/angler-metrics/scripts ~/.cache/angler
   ```

   - By default it reads only the newest release tag. Add `--since <version>` (13.10.0 or later) to read every release from that version on. Use it when the user asks, or when releases were skipped since the last Angler update: a major that only a skipped release supported would otherwise be missed.
   - It edits `metric_names.txt` in `A` in place and writes the PR description to the file it prints.
   - It never removes entries. Removals (entries no agent version could ever have emitted) are rare and done by hand.

3. **Show the user the PR in your reply.** Command output isn't rendered, so the user only sees the PR as markdown if you write it out in your message:
   - Copy everything under `# PR to create` (title and description) into your reply as markdown, not inside a code block, so it renders the way it will on the PR. Don't rephrase or add to it.
   - Then the diff from `git -C ~/.cache/angler diff`, in a ```` ```diff ```` code block.
   - Then summarize `# Notes outside of PR` briefly, under its own heading. Those never go in the PR. Don't bring up undici: its existing entries are kept as-is on purpose.
   - If the output says there are no changes, tell the user and stop.

4. **Ask with the AskUserQuestion tool.** Ask one question, header `Angler PR`: "Open this Angler PR for version X.Y.Z?". Offer two options:
   - **Yes, open the PR**: go to step 5.
   - **No, abort**: stop. Nothing has been created in Angler.

   If the user picks "Other" to change the PR, explain that the content comes from the agent source, so it isn't edited before opening. They can open it and edit it in source.datanerd.us, or abort.

   Never run step 5 without an explicit "Yes, open the PR".

5. **Open the PR.** With `BRANCH=node-agent/metrics-vX.Y.Z` and the title from the output:
   - If the branch already exists (`git -C ~/.cache/angler ls-remote --heads origin $BRANCH` prints anything), don't open another. Show the existing PR (`gh pr list --head $BRANCH --state all`, run in `A`) and stop.
   - `git -C ~/.cache/angler switch -c $BRANCH`
   - `git -C ~/.cache/angler commit -am "<title>" -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"`
   - `git -C ~/.cache/angler push -u origin $BRANCH`
   - In `A`: `gh pr create --base master --head $BRANCH --title "<title>" --body-file <PR description file>`. Ready for review, not a draft. Never merge it.
   - Give the user the PR URL.

## How entries are decided

- **Added:** a release's subscriber `versionRange` covers a published major, and that major's newest release contains the code the subscriber patches.
- **Kept for older agents** (note): majors the newest release no longer supports. Older agents still emit them, so they stay.
- **Held back** (note): in range, but the package has nothing for the subscriber to patch, or the tarball couldn't be checked.
- `diagnostics_channel` subscribers (undici) have no `versionRange` to derive majors from, so their existing entries are kept as they are.

## Tests

```sh
node --test '.claude/skills/angler-metrics/test/*.test.js'
```
