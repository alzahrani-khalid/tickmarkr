#!/bin/sh
# Print just the new checkout path. Never write in the caller's project.
set -eu
repo=$(mktemp -d "${TMPDIR:-/tmp}/shipping.XXXXXXXX")
cd "$repo"
git init -q -b main
git config user.name 'Shipping demo'
git config user.email 'demo@example.invalid'
git config commit.gpgsign false
printf '%s\n' 'Shipping costs $5. Orders of $50 or more should ship free.' > README.md
printf '%s\n' 'module.exports = total => 5' > shipping.cjs
printf '%s\n' '{"private":true,"scripts":{"test":"node --test shipping.test.cjs"}}' > package.json
cat > shipping.test.cjs <<'JS'
const test = require('node:test')
const assert = require('node:assert/strict')
const shipping = require('./shipping.cjs')
test('49 costs 5', () => assert.equal(shipping(49), 5))
test('100 ships free', () => assert.equal(shipping(100), 0))
JS
# The suite and criterion are fixed before the feature branch starts.
cat > criteria.txt <<'CHECK'
command: node -e "require('node:assert/strict').equal(require('./shipping.cjs')(50), 0, '50 must ship free')"
CHECK
git add README.md shipping.cjs package.json shipping.test.cjs criteria.txt
git commit -qm 'Set up shipping requirement and checks'
git switch -qc feature
printf '%s\n' 'module.exports = total => total > 50 ? 0 : 5' > shipping.cjs
git commit -qam 'Offer free shipping'
pwd -P
