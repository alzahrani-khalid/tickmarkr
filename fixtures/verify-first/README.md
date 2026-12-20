# Check a committed shipping change

Use Git 2.28+, Node 20.3+, npm, a POSIX shell with Bash and `mktemp`, and
`tickmarkr` on PATH. From this directory, in an interactive shell:

```sh
repo=$(sh setup.sh) && cd "$repo"
npm test
check() { tickmarkr verify --base main --criteria criteria.txt --files shipping.cjs --no-review; }
check
```

Both tests pass. Acceptance fails (exit 2): 50 must ship free. No agent setup
or login. Review is normally on; this example explicitly disables it. Only run
trusted code: the checks and both commits can execute programs as you.

```sh
printf '%s\n' 'module.exports = total => total >= 50 ? 0 : 5' > shipping.cjs
echo 'Extra note' >> README.md
git commit -qam 'Fix boundary plus unrelated note'
check
```

Scope fails (exit 2). In this disposable checkout only, undo the unrelated note:

```sh
git restore --source=main README.md
git commit -qam 'Keep only the shipping change'
check
```

Expect exit 0 with evidence, scope, acceptance and test passing. No merge.
