import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const source = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");

// B1: construct the only allowed port and contract S differences, then compare every shipped byte.
test("the shipped board.tsx equals the reference board.tsx line for line except the state types import the tickmarkr-board reopen footer the spec-naming head the contract S stale additions the row 393 ended-run lines and the row 598 tasks done in the spec", () => {
  const reference = source("tests/fixtures/board/reference/board.tsx");
  let expected = reference;
  const replaceOne = (from: string, to: string) => {
    expect(expected.split(from), `reference contains exactly one ${from}`).toHaveLength(2);
    expected = expected.replace(from, to);
  };

  replaceOne("import type { AttemptLine, AttemptPart, RunSnapshot, TaskRow } from '../types'",
    'import type { AttemptLine, AttemptPart, RunSnapshot, TaskRow } from "./state"');
  replaceOne("type BoardState = { ticks: number; seen: number; live: boolean; sel: string | null }",
    "type BoardState = { ticks: number; seen: number; live: boolean; sel: string | null; readAt: string; unreadSec: number; readTicks: number; anchor: number }");
  replaceOne("  // The frame clock: start it once; it ticks while the run is live, and a new snapshot (a new atEpoch) restarts the count.",
    "  // The frame clock counts time since the last read even for ended runs; live ticks keep their atEpoch-based meaning.");
  replaceOne("      if (cur?.live) surface.setState({ ...cur, ticks: cur.ticks + 1 })",
    "      if (cur) surface.setState({ ...cur, ticks: cur.ticks + (cur.live ? 1 : 0), unreadSec: cur.unreadSec + 1 })");
  replaceOne("    st = { ticks: 0, seen: s.atEpoch, live, sel: null }",
    "    st = { ticks: 0, seen: s.atEpoch, live, sel: null, readAt: s.readAt, unreadSec: 0, readTicks: 0, anchor: Math.floor(Date.now() / 1000) }");
  replaceOne(`  } else if (st.seen !== s.atEpoch || st.live !== live) {
    st = { ...st, ticks: 0, seen: s.atEpoch, live }
    surface.setState(st)
  }
  const now = s.atEpoch + (live ? st.ticks : 0)`, `  } else if (st.seen !== s.atEpoch || st.live !== live || st.readAt !== s.readAt) {
    const newRead = st.readAt !== s.readAt
    const ticks = st.seen !== s.atEpoch || st.live !== live ? 0 : st.ticks
    st = { ...st, ticks, seen: s.atEpoch, live, readAt: s.readAt, unreadSec: newRead ? 0 : st.unreadSec, readTicks: newRead ? ticks : st.readTicks, anchor: newRead ? Math.floor(Date.now() / 1000) : st.anchor }
    surface.setState(st)
  }
  const stale = st.unreadSec >= 30
  const now = s.atEpoch + (live ? stale ? st.readTicks : st.ticks : 0)
  // queue row 393 (D-2187 add.16): atEpoch is the run's end once ended, so the age clock is wall time
  // anchored at this read plus the frame timer. Live durations keep \`now\`.
  const frame = st.anchor + st.unreadSec
  const age = ageOf(frame - (s.endEpoch ?? frame))`);
  replaceOne("  const life = s.ended", "  const life = stale ? { word: `STALE · read ${s.readAt}`, color: INK.warn } : s.ended");
  replaceOne("        word: s.ended.owed === null ? 'ENDED · owed unknown' : s.ended.owed > 0 ? `ENDED · owes ${s.ended.owed}` : 'ENDED',",
    "        word: `${s.ended.owed === null ? 'ENDED · owed unknown' : s.ended.owed > 0 ? `ENDED · owes ${s.ended.owed}` : 'ENDED'} · ended ${hmOf(s.endEpoch ?? s.atEpoch)} · ${age} ago`,");
  replaceOne("        <Box key=\"head-2\"", "        {stale ? <Text color={INK.warn}>not refreshed since {s.readAt} — /tickmarkr-board reloads it</Text> : null}\n        {s.ended ? <Text color={INK.warn}>{`no run live — showing the last run, ${s.runId}, ended ${age} ago`}</Text> : null}\n        {s.ended && s.supersededBy ? <Text color={INK.warn}>{`older than release ${s.supersededBy} — a newer run left no journal under these roots`}</Text> : null}\n        <Box key=\"head-2\"");
  replaceOne("<Text bold>{s.runId.replace(/^run-/, '').replace(/-0+(\\d+)$/, ' · #$1')}</Text>",
    "<Text bold>{s.spec ? `${s.spec} · ${s.runId.replace(/^.*-0*(?=\\d+$)/, '#')}` : s.runId.replace(/^run-/, '').replace(/-0+(\\d+)$/, ' · #$1')}</Text>");
  replaceOne("/run-progress reopens", "/tickmarkr-board reopens");
  replaceOne(`const dur = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec))
  return s >= 3600 ? \`\${Math.floor(s / 3600)}h \${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m\` : s >= 60 ? \`\${Math.floor(s / 60)}m \${String(s % 60).padStart(2, '0')}s\` : \`\${s}s\`
}`, `const dur = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec))
  return s >= 3600 ? \`\${Math.floor(s / 3600)}h \${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m\` : s >= 60 ? \`\${Math.floor(s / 60)}m \${String(s % 60).padStart(2, '0')}s\` : \`\${s}s\`
}
/** Age of an ended run (queue row 393, D-2187 add.16): the frame clock minus endEpoch, floored. A negative difference reads \`0m\`. */
const ageOf = (sec: number): string => {
  const s = Math.max(0, Math.floor(sec))
  if (s >= 48 * 3600) return \`\${Math.floor(s / 86400)}d\`
  if (s >= 3600) return \`\${Math.floor(s / 3600)}h\`
  return \`\${Math.floor(s / 60)}m\`
}
/** Local \`HH:MM\` of an epoch, rounded the way the reader formats \`readAt\`. */
const hmOf = (epoch: number): string => {
  const d = new Date(Math.floor(Math.round(epoch * 1e6) / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  return \`\${two(d.getHours())}:\${two(d.getMinutes())}\`
}`);
  replaceOne("    if (!s.id) return [{ ...lead, text: `${lead.text}…` }]",
    "    if (!s.id) return [{ ...lead, text: `${lead.text}…` }]\n    // queue row 393 (D-2187 add.16): an oracles judge is not a harness, so the seat has no mark\n    if (s.id === 'oracles') return [{ ...lead, text: `${lead.text}oracles` }]");
  replaceOne("/** The harnesses seated anywhere in the run, in first-seen order, for the legend under the board. */\nconst harnessesOf = (s: RunSnapshot): string[] =>\n  [...new Set(s.tasks.flatMap(t => [t.worker, t.judge, t.reviewer]).filter(Boolean).map(id => splitSeat(id).harness))]",
    "/** The harnesses seated anywhere in the run, in first-seen order, for the legend under the board. `oracles` is not one (row 393, D-2187 add.16). */\nconst harnessesOf = (s: RunSnapshot): string[] =>\n  [...new Set(s.tasks.flatMap(t => [t.worker, t.judge, t.reviewer]).filter(id => id !== '' && id !== 'oracles').map(id => splitSeat(id).harness))]");
  // B1, queue row 398 (D-2187 add.24): the cannot-finish ETA, the blocked state, the exclusion lines and the reason drawn once.
  replaceOne("/** A pill's glyph", "/** Queue row 398 (D-2187 add.24): a blocked task has not started either, so its pill and colour read as pending's. */\nconst idle = (t: TaskRow): boolean => t.state === 'pending' || t.state === 'blocked'\n\n/** A pill's glyph");
  replaceOne("t.state === 'pending' ? '○'", "idle(t) ? '○'");
  replaceOne("  : t.state === 'worker' ? { word: 'RUNNING'",
    "  : t.state === 'blocked' ? { word: 'BLOCKED', color: INK.fail } // row 398 (D-2187 add.24): stranded behind a stop\n  : t.state === 'worker' ? { word: 'RUNNING'");
  replaceOne("t.state === 'pending' ? 'subtle'", "idle(t) ? 'subtle'");
  replaceOne("            {t.state === 'pending'", "            {idle(t)");
  replaceOne("  const eta = s.eta\n",
    "  // queue row 398 (D-2187 add.24): a run that cannot finish names its stopped roots instead of promising a time\n  const eta = s.eta?.cannotFinish ? `cannot finish · stopped by ${s.eta.stoppedBy.join(', ')}`\n    : s.eta\n");
  replaceOne("            eta ? <Text color=\"subtle\">{eta}</Text> : null,",
    "            eta ? <Text color={s.eta?.cannotFinish ? INK.fail : 'subtle'}>{eta}</Text> : null,");
  replaceOne("            {red && t.note ? <Text color={stateColor(t)} wrap=\"truncate-end\">{clip(`↳ ${t.note}`, room)}</Text> : null}",
    "            {/* row 398 (D-2187 add.24): the reason is drawn once (no ↳ line when the now-sentence already carries it) and wraps whole */}\n            {red && t.note && !nowOf(t).includes(t.note) ? <Text color={stateColor(t)} wrap=\"wrap\">{`↳ ${t.note}`}</Text> : null}");
  replaceOne("a newer run left no journal under these roots`}</Text> : null}\n",
    "a newer run left no journal under these roots`}</Text> : null}\n        {/* queue row 398 (D-2187 add.24): one line per channel excluded run-wide; none without an entry */}\n        {(s.exclusions ?? []).map(x => <Text color={INK.warn}>{`excluded run-wide: ${x.channel} — ${x.cause} (journal line ${x.line})`}</Text>)}\n");

  // B1, queue row 408 (D-2187 add.48 and add.49): the budget's `more` prop and the one more-tasks line after the last card.
  replaceOne("export type BoardProps = { snap: RunSnapshot; error: string | null; fit?: number; marks?: 'glyph' | 'devicons' }",
    "/** `more` (queue row 408, D-2187 add.48 and add.49): the count of last tasks the board budget left out of `snap`. */\nexport type BoardProps = { snap: RunSnapshot; error: string | null; fit?: number; marks?: 'glyph' | 'devicons'; more?: number }");
  replaceOne("  const { snap: s, error, fit = 1, marks: logos = 'glyph' } = raw as unknown as BoardProps",
    "  const { snap: s, error, fit = 1, marks: logos = 'glyph', more = 0 } = raw as unknown as BoardProps");
  replaceOne("        {s.tasks.map(t => card(t, t.id === s.needsYou[0]?.task))}\n      </Box>\n",
    "        {s.tasks.map(t => card(t, t.id === s.needsYou[0]?.task))}\n      </Box>\n      {/* queue row 408 (D-2187 add.48 and add.49): the budget left the last tasks out; one line counts them */}\n      {more > 0 ? <Text key=\"more\" color=\"subtle\" wrap=\"truncate-end\">{`+${more} more tasks (see tickmarkr status)`}</Text> : null}\n");

  // R239, PORT-RULES B11: the halted pane table.
  replaceOne("export const cellMarks = (t: TaskRow): Mark[] => {\n",
    "export const cellMarks = (t: TaskRow, halted = false): Mark[] => {\n");
  replaceOne("  if (t.state !== 'gates' || checksRed) return marks\n",
    "  if (halted || t.state !== 'gates' || checksRed) return marks\n");
  replaceOne("const seats = (t: TaskRow, logos: BoardProps['marks']): Piece[] => {\n  const [, a, r] = cellMarks(t)\n",
    "const seats = (t: TaskRow, logos: BoardProps['marks'], halted: boolean): Piece[] => {\n  const [, a, r] = cellMarks(t, halted)\n");
  replaceOne("    t.worker ? { role: 'worker', id: t.worker, active: t.state === 'worker' } : null,\n",
    "    t.worker ? { role: 'worker', id: t.worker, active: !halted && t.state === 'worker' } : null,\n");
  replaceOne("  const now = s.atEpoch + (live ? stale ? st.readTicks : st.ticks : 0)\n",
    "  // R239, PORT-RULES B11: work stops at the last journal evidence. Age and staleness use the ticking frame clock.\n  const halt = s.halted\n  const now = halt?.at ?? s.atEpoch + (live ? stale ? st.readTicks : st.ticks : 0)\n  const stoppedAt = halt ? hmOf(halt.at) : ''\n  const stopped = (t: TaskRow): boolean => halt !== undefined && (t.state === 'worker' || t.state === 'waiting' || t.state === 'gates')\n");
  replaceOne("  // anchored at this read plus the frame timer. Live durations keep `now`.\n",
    "  // anchored at this read plus the frame timer.\n");
  replaceOne("  const life = stale ? { word: `STALE · read ${s.readAt}`, color: INK.warn } : s.ended\n",
    "  const life = stale ? { word: `STALE · read ${s.readAt}`, color: INK.warn } : halt\n    ? { word: `DAEMON DOWN · stopped ${stoppedAt} · ${ageOf(frame - halt.at)} ago`, color: INK.fail }\n    : s.ended\n");
  replaceOne("  const eta = s.eta?.cannotFinish ? `cannot finish · stopped by ${s.eta.stoppedBy.join(', ')}`\n",
    "  const eta = halt ? 'no ETA · daemon down'\n    : s.eta?.cannotFinish ? `cannot finish · stopped by ${s.eta.stoppedBy.join(', ')}`\n");
  replaceOne("  const elapsed = s.startEpoch == null ? '' : `${dur((s.endEpoch ?? now) - s.startEpoch)} elapsed`\n",
    "  const elapsed = s.startEpoch == null ? '' : `${dur((halt?.at ?? s.endEpoch ?? now) - s.startEpoch)} elapsed`\n");
  replaceOne("    const st = statusOf(t)\n    const marks = cellMarks(t)\n",
    "    const isStopped = stopped(t)\n    const st = isStopped ? { word: 'STOPPED', color: INK.fail } : statusOf(t)\n    const marks = cellMarks(t, halt !== undefined)\n");
  replaceOne("    const ms = seats(t, logos)\n",
    "    const ms = seats(t, logos, halt !== undefined)\n");
  replaceOne("        borderColor={red ? stateColor(t) : working ? INK.warn : INK.chrome}>\n",
    "        borderColor={isStopped ? INK.fail : red ? stateColor(t) : working ? INK.warn : INK.chrome}>\n");
  replaceOne("            {t.state === 'done' ? null : <Text color={stateColor(t)} wrap=\"wrap\">{nowOf(t)}</Text>}\n",
    "            {t.state === 'done' ? null : <Text color={isStopped ? INK.fail : stateColor(t)} wrap=\"wrap\">{isStopped ? `stopped ${stoppedAt} · was ${nowOf(t)}` : nowOf(t)}</Text>}\n");
  replaceOne("        {stale ? <Text color={INK.warn}>not refreshed since {s.readAt} — /tickmarkr-board reloads it</Text> : null}\n",
    "        {stale ? <Text color={INK.warn}>not refreshed since {s.readAt} — /tickmarkr-board reloads it</Text> : null}\n        {halt ? <Text color={INK.warn} wrap=\"wrap\">{`daemon stopped at ${stoppedAt} (${halt.cause === 'deliberate' ? (halt.signal === null ? 'deliberate exit' : `deliberate exit, ${halt.signal}`) : 'no exit cause recorded'}) — work times stop at its last journal event${s.from === 'remote' ? '' : `; tickmarkr resume ${s.runId} continues the run`}`}</Text> : null}\n");
  replaceOne("            eta ? <Text color={s.eta?.cannotFinish ? INK.fail : 'subtle'}>{eta}</Text> : null,\n",
    "            eta ? <Text color={halt || s.eta?.cannotFinish ? INK.fail : 'subtle'}>{eta}</Text> : null,\n");
  replaceOne("              : <Text backgroundColor={stateColor(t)} color={INK.ink} bold>{` ${pillGlyph(t)} ${t.id} `}</Text>}\n",
    "              : <Text backgroundColor={stopped(t) ? INK.fail : stateColor(t)} color={INK.ink} bold>{` ${stopped(t) ? '■' : pillGlyph(t)} ${t.id} `}</Text>}\n");
  replaceOne("      {s.needsYou.length ? (\n",
    "      {s.needsYou.length || (halt && s.approvalWindow) ? (\n");
  replaceOne("          <Text color={INK.park} bold wrap=\"truncate-end\">\n",
    "          {s.needsYou.length ? <Text color={INK.park} bold wrap=\"truncate-end\">\n");
  replaceOne("            {clip(`◍ ${s.needsYou.map(n => n.task).join(', ')} ${s.needsYou.length > 1 ? 'need' : 'needs'} you — the approve command is in ${s.needsYou.length > 1 ? 'their cards' : 'its card'}`, TW - 4)}\n          </Text>\n",
    "            {clip(`◍ ${s.needsYou.map(n => n.task).join(', ')} ${s.needsYou.length > 1 ? 'need' : 'needs'} you — the approve command is in ${s.needsYou.length > 1 ? 'their cards' : 'its card'}`, TW - 4)}\n          </Text> : null}\n");
  replaceOne("            if (!w) return null\n",
    "            if (!w) return null\n            if (halt) return <Text color={INK.warn} bold wrap=\"wrap\">approval window — daemon down, nothing closes it until the run resumes</Text>\n");
  replaceOne("                <Box key={`time-bar-${t.id}`} flexShrink={0}><Text color={t.endEpoch == null ? stateColor(t) : INK.accent}>{bar(spanOf(t) / longest, barW)}</Text></Box>\n                <Box key={`time-dur-${t.id}`} flexShrink={0}><Text color={t.endEpoch == null ? stateColor(t) : 'subtle'} bold={t.endEpoch == null}>\n                  {`${dur(spanOf(t))}${t.endEpoch == null ? (t.state === 'parked' ? ' · parked' : ' · running') : ''}`}\n",
    "                <Box key={`time-bar-${t.id}`} flexShrink={0}><Text color={t.endEpoch == null ? stopped(t) ? INK.fail : stateColor(t) : INK.accent}>{bar(spanOf(t) / longest, barW)}</Text></Box>\n                <Box key={`time-dur-${t.id}`} flexShrink={0}><Text color={t.endEpoch == null ? stopped(t) ? INK.fail : stateColor(t) : 'subtle'} bold={t.endEpoch == null}>\n                  {`${dur(spanOf(t))}${t.endEpoch == null ? (t.state === 'parked' ? ' · parked' : halt ? ' · stopped' : ' · running') : ''}`}\n");

  // R239, PORT-RULES B12: the source-aware frame and display-only remote table.
  replaceOne("type BoardState = { ticks:", "type BoardState = { identity: string; ticks:");
  replaceOne("const Board: ClientModule", `// R239, PORT-RULES B12: the frame and the open latch share a source-plus-run-id key.
export const boardIdentity = (s: RunSnapshot): string => \`\${s.from ?? 'local'}:\${s.runId}\`

const Board: ClientModule`);
  replaceOne("  const live = s.ended === null\n",
    "  const live = s.ended === null\n  const remote = s.from === 'remote'\n  const identity = boardIdentity(s)\n");
  replaceOne("    st = { ticks: 0, seen:", "  }\n  if (st?.identity !== identity) {\n    st = { identity, ticks: 0, seen:");
  replaceOne("                <Button key={`copy-${t.id}`}", "                {remote ? null : <Button key={`copy-${t.id}`}");
  replaceOne("surface.post({ copy: need.cmd })} />", "surface.post({ copy: need.cmd })} />}");
  replaceOne("{need.cmd}</Text>", "{remote ? `${need.cmd} · on the remote board source` : need.cmd}</Text>");
  replaceOne("        {stale ? <Text", '        {remote ? <Text color="subtle">read from the remote board source</Text> : null}\n        {stale ? <Text');
  replaceOne("s.from === 'remote' ? ''", "remote ? '; resume it on the remote board source'");
  replaceOne("attempts${s.needsYou.length ?", "attempts${!remote && s.needsYou.length ?");

  // B13: BOARD-HOST liveness, recency and stale work clocks.
  replaceOne(`}
const fill = (text: string, since: number | null | undefined, now: number): string => (since == null ? text : text.replace('{since}', dur(now - since)))
`, `}

export const readableLastEvent = (s: RunSnapshot): number | null => {
  const at = s.lastEventEpoch
  return typeof at === 'number' && Math.abs(at) <= 8640000000000 ? at : null
}
const fill = (text: string, since: number | null | undefined, now: number): string => (since == null ? text : text.replace('{since}', dur(now - since)))
`);
  replaceOne(`  // R239, PORT-RULES B11: work stops at the last journal evidence. Age and staleness use the ticking frame clock.
  const halt = s.halted
  const now = halt?.at ?? s.atEpoch + (live ? stale ? st.readTicks : st.ticks : 0)
  const stoppedAt = halt ? hmOf(halt.at) : ''
`, `  // R239, PORT-RULES B11: work stops at the last journal evidence. Age and staleness use the ticking frame clock.
  const halt = s.alive === false ? s.halted : undefined
  const now = halt?.at ?? s.atEpoch + (live ? stale && s.alive !== null ? st.readTicks : st.ticks : 0)
  const stoppedAt = halt ? hmOf(halt.at) : ''
`);
  replaceOne(`  const age = ageOf(frame - (s.endEpoch ?? frame))
  const cols = surface.columns
`, `  const age = ageOf(frame - (s.endEpoch ?? frame))
  const eventAt = readableLastEvent(s)
  const event = eventAt === null ? null : { at: eventAt, age: frame - eventAt }
  const foreign = live && s.alive === null && s.host?.relation === 'foreign' ? s.host : undefined
  const quiet = foreign !== undefined && event !== null && event.age > foreign.boundSec
  const cols = surface.columns
`);
  replaceOne(`      }
    : s.alive ? { word: 'LIVE', color: INK.pass } : { word: 'DAEMON DOWN', color: INK.fail }
`, `      }
    : foreign
    ? event === null ? { word: \`ON \${foreign.name} · last event time unavailable\`, color: INK.warn }
      : event.age < 0 ? { word: \`ON \${foreign.name} · last event \${hmOf(event.at)} · clock ahead\`, color: INK.warn }
      : quiet ? { word: \`ON \${foreign.name} · QUIET \${ageOf(event.age)} · not proven down\`, color: INK.warn }
      : { word: \`RUNNING ON \${foreign.name} · last event \${ageOf(event.age)} ago (\${hmOf(event.at)})\`, color: INK.pass }
    : s.alive === null
    ? { word: \`daemon liveness unknown\${event === null ? '' : \` · last event \${ageOf(event.age)} ago\`}\`, color: INK.warn }
    : s.alive ? { word: 'LIVE', color: INK.pass } : { word: 'DAEMON DOWN', color: INK.fail }
`);
  replaceOne(`          <Text color={INK.chrome}>│</Text>
          <Text color={life.color} bold>● {life.word}</Text>
        </Box>
`, `          <Text color={INK.chrome}>│</Text>
          <Text color={life.color} bold {...(live && s.alive === null && !stale ? { wrap: 'wrap' as const } : {})}>● {life.word}</Text>
        </Box>
`);
  replaceOne(`        {stale ? <Text color={INK.warn}>not refreshed since {s.readAt} — /tickmarkr-board reloads it</Text> : null}
        {halt ? <Text color={INK.warn} wrap="wrap">{\`daemon stopped at \${stoppedAt} (\${halt.cause === 'deliberate' ? (halt.signal === null ? 'deliberate exit' : \`deliberate exit, \${halt.signal}\`) : 'no exit cause recorded'}) — work times stop at its last journal event\${remote ? '; resume it on the remote board source' : \`; tickmarkr resume \${s.runId} continues the run\`}\`}</Text> : null}
`, `        {stale ? <Text color={INK.warn}>not refreshed since {s.readAt} — /tickmarkr-board reloads it</Text> : null}
        {quiet ? <Text color={INK.warn} wrap="wrap">use the configured remote board source.</Text> : null}
        {halt ? <Text color={INK.warn} wrap="wrap">{\`daemon stopped at \${stoppedAt} (\${halt.cause === 'deliberate' ? (halt.signal === null ? 'deliberate exit' : \`deliberate exit, \${halt.signal}\`) : 'no exit cause recorded'}) — work times stop at its last journal event\${remote ? '; resume it on the remote board source' : \`; tickmarkr resume \${s.runId} continues the run\`}\`}</Text> : null}
`);

  // Board-phase adds a previous-run prefix and a file-only next line.
  replaceOne("  const age = ageOf(frame - (s.endEpoch ?? frame))\n",
    "  const age = ageOf(frame - (s.endEpoch ?? frame))\n  const cutoff = s.ended ? s.endEpoch : halt?.at\n  const past = typeof cutoff === 'number' && Number.isFinite(cutoff)\n  const next = past && !s.supersededBy ? s.next ?? null : null\n");
  replaceOne(">● {life.word}</Text>", ">● {next && !stale ? 'PREVIOUS RUN · ' : ''}{life.word}</Text>");
  replaceOne("{s.ended && s.supersededBy ?", "{(s.ended || halt) && s.supersededBy ?");
  replaceOne("        {/* queue row 398 (D-2187 add.24): one line",
    '        {next ? <Text color={INK.warn} wrap="wrap">{`NEXT · spec ${next.name} · file updated ${ageOf(frame - next.atEpoch)} ago`}</Text> : null}\n        {/* queue row 398 (D-2187 add.24): one line');
  replaceOne("        {/* queue row 398 (D-2187 add.24): one line",
    `        {s.roots?.problems.map(({ root, state }) => <Text color={INK.warn} wrap="wrap">{\`configured root \${root}: \${state}\`}</Text>)}
        {s.roots?.from === 'session' ? <Text color={INK.warn} wrap="wrap">this run comes from the session folder, not from a configured root</Text> : null}
        {/* queue row 398 (D-2187 add.24): one line`);
  // BOARD-PLUGIN-SKEW: one warning below the primary header row.
  replaceOne("more?: number }", "more?: number; versionWarning?: string }");
  replaceOne("more = 0 } = raw", "more = 0, versionWarning } = raw");
  replaceOne('        {remote ? <Text color="subtle">read from the remote board source</Text> : null}',
    '        {versionWarning ? <Text color={INK.warn} wrap="wrap">{versionWarning}</Text> : null}\n        {remote ? <Text color="subtle">read from the remote board source</Text> : null}');
  replaceOne("const fill = (text:",
    `/** Only the age at an operator prompt; head liveness and work clocks have their own rules. */
export const promptAge = (s: RunSnapshot, now: number): string => {
  const at = readableLastEvent(s)
  return !s.ended && s.alive !== true && at !== null && now - at > (s.host?.boundSec ?? 600)
    ? \`last event \${ageOf(now - at)} ago\` : ''
}
const fill = (text:`);
  replaceOne("  const cols = surface.columns",
    `  const recency = promptAge(s, frame)
  const cols = surface.columns`);
  replaceOne("clip(`◍ ${s.needsYou.map",
    "clip(`◍ ${recency ? `${recency} · ` : ''}${s.needsYou.map");
  replaceOne("  const card = (t: TaskRow, copyKey: boolean) => {",
    `  const first = s.needsYou[0]
  const approveKey = !remote && first && (first.offers === undefined
    ? /^tickmarkr approve(?: |$)/.test(first.cmd) && !/ --(?:waive|uphold|recheck)\\b/.test(first.cmd)
    : first.offers.some(o => o.verb === 'approve'))
  const decisions = s.needsYou.some(n => n.offers !== undefined)
  const hasCommands = s.needsYou.some(n => n.offers === undefined || n.offers.length > 0)
  const hint = !decisions ? 'the approve command is' : hasCommands ? 'decisions and commands are' : 'see the reason'
  const card = (t: TaskRow, copyKey: boolean) => {`);
  replaceOne(`            {need ? (
              <Box key={\`need-c-\${t.id}\`} flexDirection="row" columnGap={1}>
                {remote ? null : <Button key={\`copy-\${t.id}\`} label="Copy" variant="primary" {...(copyKey ? { hotkey: 'c' } : {})} onPress={() => surface.post({ copy: need.cmd })} />}
                <Box key={\`need-cmd-\${t.id}\`} flexShrink={1} minWidth={0}><Text wrap="wrap">{remote ? \`\${need.cmd} · on the remote board source\` : need.cmd}</Text></Box>
              </Box>
            ) : null}`,
    `            {need?.noDecision ? <Text color={INK.warn} wrap="wrap">{need.noDecision}</Text> : null}
            {need && (need.offers ?? [{ verb: 'approve', command: need.cmd }]).map(({ verb, command }) => (
              <Box key={\`need-c-\${t.id}-\${verb}\`} flexDirection="row" columnGap={1}>
                {remote ? null : <Button key={\`copy-\${t.id}-\${verb}\`} label="Copy" variant="primary" {...(copyKey && approveKey && verb === 'approve' ? { hotkey: 'c' } : {})} onPress={() => surface.post({ copy: command })} />}
                <Box key={\`need-cmd-\${t.id}-\${verb}\`} flexShrink={1} minWidth={0}><Text wrap="wrap">{remote ? \`\${command} · on the remote board source\` : command}</Text></Box>
              </Box>
            ))}`);
  replaceOne("you — the approve command is in ${s.needsYou.length",
    "you — ${hint} in ${s.needsYou.length");
  replaceOne("${!remote && s.needsYou.length ? ' · c copy the approve command' : ''}",
    "${approveKey ? ' · c copy the approve command' : ''}${decisions && hasCommands ? ' · commands in cards' : ''}");

  // Queue row 598: a task that its spec calls done was not merged by tickmarkr, and no gate of it passed.
  replaceOne("  if (t.state === 'done') return marks.map(",
    "  if (t.bySpec) return marks\n  if (t.state === 'done') return marks.map(");
  replaceOne("so a done task reads MERGED; QUEUED",
    "so a done task reads MERGED, unless its spec calls it done; QUEUED");
  replaceOne("? { word: 'MERGED', color",
    "? { word: t.bySpec ? 'DONE' : 'MERGED', color");
  replaceOne("  const timeOf = (t: TaskRow): string[] =>\n    t.startEpoch == null ? ['not started']",
    "  const bySpec = s.tasks.filter(t => t.bySpec).map(t => t.id)\n  const doneWord = bySpec.length ? 'done' : 'merged'\n  const timeOf = (t: TaskRow): string[] =>\n    t.bySpec ? [nowOf(t)]\n    : t.startEpoch == null ? ['not started']");
  replaceOne("{done} of {s.tasks.length} merged</Text>",
    "{done} of {s.tasks.length} {doneWord}</Text>");
  replaceOne(": 0}% merged`}",
    ": 0}% ${doneWord}`}");
  replaceOne("${s.ended.done.join(', ') || '—'}",
    "${s.ended.done.filter(id => !bySpec.includes(id)).join(', ') || '—'}${bySpec.length ? ` · done in the spec ${bySpec.join(', ')}` : ''}");
  expect(source("hooks/board/board.tsx")).toBe(expected);
});
