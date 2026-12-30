---
name: tickmarkr-verify
description: 'Check committed work with tickmarkr before calling it done. Use after you commit a change, before you open or update a pull request, or when asked "check this commit", "verify this branch" or "is this really done?". Not for starting runs.'
metadata:
  installed-by: tickmarkr
---

# Check a commit with tickmarkr

`tickmarkr verify` checks what was committed, from outside the session that wrote it. Your own test run does not
replace it. With `--local` it asks no model and needs no login. It never merges.

## Before you change code

1. If the user names a criteria file, or the base branch has one, use it unchanged.
2. If there is none and the tests do not cover what was asked, write one **outside the repository** and show it to the
   user. One line for each requirement:

   ```text
   command: node -e "require('node:assert').equal(require('./shipping.cjs')(50), 0)"
   test: ships free at exactly 50
   ```

   `command:` passes when it ends with exit code 0. `test:` runs the test with that exact title.
3. A line that passes before your change proves nothing about it. Write one that fails now, and never fit it afterwards to
   what the code does.

## After you commit

In the root of the repository, with nothing uncommitted:

```sh
tickmarkr verify --local --base main --files 'src/shipping/**' --criteria /outside/criteria.txt
```

- `--base`: the branch that the work will go into.
- `--files`: what the task allowed you to change. Repeat it for more. Take it from the request, never from your own diff.
- Leave out `--files` or `--criteria` only where the request gives none.
- Run it again after each further commit. An answer is about one commit.

## Read the answer

| Answer | Exit code | What to do |
| --- | --- | --- |
| GREEN | 0 | Every check that was asked for ran and passed. Report it. |
| RED | 2 | A check failed. Fix the code, commit, check again. After three times on the same check, stop and show the user. |
| INCOMPLETE | 3 | Nothing failed, but a check did not run. The commit is not checked. The output says which one and why. |
| none | other | It could not start, for example because of uncommitted files. Fix the cause that it names, or report it. |

If no test command is known, look for it in the README or the CI file, pass it with `--test '<command>'`, and name it in
your report. If you find none, ask. If `--local` is an unknown option, tickmarkr is older than 3.0.0: say so and stop.

## Never

- Never skip, delete or loosen a test, and never change a criterion, the test command, a CI file or `.tickmarkr/config.yaml`
  to get GREEN. If one of them is wrong, stop and say which one and why.
- Never add `--no-acceptance` or `gates.noTests`, and never drop `--files` or `--criteria`, to get another answer.
- Never call work done on RED, INCOMPLETE or a check that did not start.
- Never merge or push because the answer is GREEN. The user decides.

## Report

The answer, the commit, the base, what ran, what did not run, and every existing test that you changed.

`Old tests:` can name tests that passed before your change and whose old version fails on the new code, also where the answer is
GREEN. For each one, say which words of the request ask for the new behavior. If none do, the code is wrong and not the test: put
the test back, fix the code and check again.
