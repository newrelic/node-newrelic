#! /bin/sh

# Copyright 2026 New Relic Corporation. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Fail when a test run leaves log files behind in the repository.
#
# No `.log` files are tracked in the repository, and CI starts from a clean
# checkout, so any found after the tests have run were written by them. Each
# one is reported as a GitHub Actions error annotation.
#
# The security agent writes its own logs under `nr-security-home`, which is
# expected when it is enabled, so that directory is skipped.

leftovers=$(find . -name '*.log' -type f -not -path '*/node_modules/*' -not -path '*/nr-security-home/*' | sort)

if [ -z "$leftovers" ]; then
  echo "No leftover log files."
  exit 0
fi

echo "$leftovers" | while IFS= read -r file; do
  file=${file#./}
  echo "::error file=${file}::Test run left behind a log file: ${file}"
done
exit 1
