# tickmarkr

A pane beside a Pi Roam session that shows the newest tickmarkr run of the folder the conversation works in: what waits for you, every
task with its seven checks, and the run's report. You can approve, waive, send back or re-check a waiting task from there, or
from the request you get in your Inbox when you ask to be told.

It comes with tickmarkr and has tickmarkr's version. It needs Pi Roam 1.12 or later, and tickmarkr installed on each machine
whose runs you want to see.

## Install

```sh
npm install -g tickmarkr
pi-roam plugin install "$(tickmarkr-pi-roam --plugin)"
```

After you update tickmarkr, run `pi-roam apply`, or press **Apply** on the Plugins page.

Open a session that works in a repository with tickmarkr runs, and pick **tickmarkr** among its side views.

## What it does and does not do

- **It reads through tickmarkr's own commands** on the session's machine: `tickmarkr status --json`, every five seconds while a
  run works and someone looks, and `tickmarkr report`. It stores nothing of a run. When the machine goes away, the last look
  stays on screen with its time, and the pane goes on by itself once the machine is back.
- **It sends only decisions tickmarkr offers.** The pane shows a button for each command tickmarkr printed for that waiting task,
  reads the run again when you confirm, and sends that command with your name and your reason. A task that moved on meanwhile
  takes no decision. If the machine goes away before tickmarkr answers, the pane says that the decision may or may not be
  recorded. Each argument is passed as an argument, never as shell text.
- **Only people who may use the machine** at the session see a run or decide on it: they could run tickmarkr there themselves.
  The access is checked again just before a decision is sent. Agents get no tools from this plugin.
- **It starts, resumes and stops no run.** When a run has stopped, a decision waits for `tickmarkr resume`, and the pane says so.
- **Requests in your Inbox** are off until you turn on "Tell me when a task needs me". You then get one request per waiting task,
  also with no page open, and one only when several of your sessions work in the same folder. It opens the task as it is now, with
  the same decisions as the pane. It goes away after a day; the pane still offers the decision. A task that needs a wider file
  scope gets a request too, and is answered in a terminal.
- **It decides only on the newest run, and only while its tasks are the project's.** Once a newer run has started, or
  `tickmarkr compile` has replaced the tasks, the pane offers no decision on the old run.

It keeps two small tables in Pi Roam: who asked to be told about which folder, and which waiting tasks they were told about. A
request holds the folder and the ids of the run and the task, never a title or a reason. The tables are cleared with the session
or the person; Pi Roam keeps closed requests in your History.

## Develop

From a checkout of tickmarkr:

```sh
scripts/check-pi-roam-plugin.sh
```

It copies this folder, installs the tools beside the copy, and runs TypeScript, Biome, `pi-roam plugin check`, the server tests
and the pane's tests in Chrome or Chromium (`CHROMIUM_BIN` names one it doesn't find by itself). `npm install` in this folder
itself does not work for the tests: Pi Roam's builder refuses its own files when Pi Roam is installed inside the plugin.

`cli.ts` holds everything that knows tickmarkr's output, and imports nothing: tickmarkr's own test suite runs it against the real
commands. `tsconfig.json` repeats Pi Roam's compiler options instead of extending them, because that suite reads this folder
without Pi Roam installed; `pi-roam plugin check` warns about it.
