import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { skillCorpus } from './helpers/skill-reading.js'

const claudePath = path.join(process.cwd(), '.claude')
const claudeSkillsExist = fs.existsSync(claudePath)

// This contract applies in a clean export too (no installed .claude directory).
describe('permission choice for direct launches', () => {
  const corpus = (name: string) => skillCorpus(path.join(process.cwd(), 'skills', `tickmarkr-${name}`))
  const rule = corpus('overseer').match(/^## Direct agent permissions\n[\s\S]+?(?=^## )/m)?.[0] ?? ''
  const unsafe = /bypassPermissions|dangerously-bypass-approvals-and-sandbox|dangerously-skip-permissions|--yolo|--sandbox danger-full-access/
  it('requires the user to confirm a single exact new seat, never a file, denial or retry', () => {
    const words = rule.replace(/\s+/g, ' ')
    for (const term of ['Only the operator', 'one exact new seat name', 'refuse the option', 'explicit operator confirmation',
      'launch nothing', 'one launch only', 'including a plain host', 'consume it before starting',
      '--permission-mode bypassPermissions', '--dangerously-bypass-approvals-and-sandbox']) expect(words).toContain(term)
    expect(rule).not.toMatch(/(?:agent start|terminal create|hc run|codex exec)/)
  })
  it.each(['loop', 'auto', 'overseer'])('%s links the option but never uses it in default launch commands', (name) => {
    const defaults = corpus(name).replace(rule, '')
    expect(defaults).toContain('[--bypass-permissions=<seat>]')
    expect(defaults).toContain('#direct-agent-permissions)')
    expect(defaults).not.toMatch(unsafe)
    expect(defaults).toContain('--permission-mode dontAsk')
    expect(defaults).toContain('-a never --sandbox workspace-write')
    expect(defaults).toContain('daemon-managed seats')
  })
})

describe.skipIf(!claudeSkillsExist)('skills-pipeline-layout', () => {
  it('the overseer skill names the dedicated consultant tab rule', () => {
    const overseerPath = path.join(process.cwd(), '.claude', 'skills', 'tickmarkr-overseer', 'SKILL.md')
    const content = skillCorpus(path.dirname(overseerPath))
    expect(content).toContain('Dedicated consultant tab')
    expect(content).toMatch(/consultant[s]? .*[p|t]ab/)
  })

  it('the overseer skill names the scoper worktree rule', () => {
    const overseerPath = path.join(process.cwd(), '.claude', 'skills', 'tickmarkr-overseer', 'SKILL.md')
    const content = skillCorpus(path.dirname(overseerPath))
    expect(content).toContain('Scoper worktree rule')
    expect(content).toMatch(/scoper|worktree/)
  })

  it('the loop skill names the dedicated consultant tab rule', () => {
    const loopPath = path.join(process.cwd(), 'skills', 'tickmarkr-loop', 'SKILL.md')
    const content = skillCorpus(path.dirname(loopPath))
    expect(content).toContain('Dedicated consultant tab rule')
    expect(content).toMatch(/consultant[s]? .*[p|t]ab/)
  })

  it('the two loop skill copies are identical', () => {
    const publicLoopPath = path.join(process.cwd(), 'skills', 'tickmarkr-loop', 'SKILL.md')
    const privateLoopPath = path.join(process.cwd(), '.claude', 'skills', 'tickmarkr-loop', 'SKILL.md')

    const publicContent = fs.readFileSync(publicLoopPath, 'utf-8')
    const privateContent = fs.readFileSync(privateLoopPath, 'utf-8')

    expect(publicContent).toBe(privateContent)
  })

  it('the skill layout rules place consultants in a dedicated tab that outlives the orchestrator tab', () => {
    const overseerPath = path.join(process.cwd(), '.claude', 'skills', 'tickmarkr-overseer', 'SKILL.md')
    const loopPath = path.join(process.cwd(), 'skills', 'tickmarkr-loop', 'SKILL.md')

    const overseerContent = skillCorpus(path.dirname(overseerPath))
    const loopContent = skillCorpus(path.dirname(loopPath))

    // Check that both skills mention the dedicated tab outliving the orchestrator
    expect(overseerContent).toMatch(/dedicated.*tab.*(?:persist|outliv|surviv)/i)
    expect(loopContent).toMatch(/dedicated.*tab.*(?:persist|outliv|surviv)/i)
  })

  it('the loop and auto skill files each name an explicit claude launch flag and an explicit codex launch flag instead of one hardcoded permission flag', () => {
    const loopPath = path.join(process.cwd(), 'skills', 'tickmarkr-loop', 'SKILL.md')
    const autoPath = path.join(process.cwd(), 'skills', 'tickmarkr-auto', 'SKILL.md')

    const loopContent = skillCorpus(path.dirname(loopPath))
    const autoContent = skillCorpus(path.dirname(autoPath))

    // Both should mention both claude and codex
    expect(loopContent).toMatch(/(?:claude|claude code)/i)
    expect(loopContent).toMatch(/codex/i)
    expect(autoContent).toMatch(/(?:claude|claude code)/i)
    expect(autoContent).toMatch(/codex/i)

    // Neither should have the old hardcoded bypassPermissions alone
    // (if it appears, it should be part of explicit choice, not the only option)
    expect(loopContent).not.toMatch(/spawn.*--permission-mode bypassPermissions[`"]?\s*[,.)]/)
    expect(autoContent).not.toMatch(/spawn.*--permission-mode bypassPermissions[`"]?\s*[,.)]/)
  })

  it('the overseer skill\'s orchestrator spawn instructions name both a claude and a codex launch form instead of one hardcoded agent binary', () => {
    const overseerPath = path.join(process.cwd(), '.claude', 'skills', 'tickmarkr-overseer', 'SKILL.md')
    const content = skillCorpus(path.dirname(overseerPath))

    // Should not have the old hardcoded "-- claude"
    expect(content).not.toMatch(/-- claude[`"']?\s*\(pin/)

    // Should mention both claude and codex in context of launching orchestrator
    expect(content).toMatch(/(?:claude|claude code).*(?:orchestrator|launch)/i)
    expect(content).toMatch(/codex.*(?:orchestrator|launch)/i)
  })

  it('the shipped overseer skill states that a standing instruction records the premise whose falsification revokes it, and the pipeline layout test asserts that section is present so the rule cannot be dropped silently', () => {
    const overseerPath = path.join(process.cwd(), 'skills', 'tickmarkr-overseer', 'SKILL.md')
    const content = skillCorpus(path.dirname(overseerPath))

    expect(content).toContain('A standing instruction carries its revocation premise')
    expect(content).toMatch(/standing rule[\s\S]*states the premise that makes it true/i)
    expect(content).toMatch(/observation that\s+would falsify that premise and revoke the rule/i)
  })

  it('the shipped overseer skill directs a tier liveness read at beat freshness and a loop liveness read at the process payload, so neither is read from a recorded pid', () => {
    const overseerPath = path.join(process.cwd(), 'skills', 'tickmarkr-overseer', 'SKILL.md')
    const content = skillCorpus(path.dirname(overseerPath))

    expect(content).toMatch(/tier's liveness is read from beat freshness/i)
    expect(content).toMatch(/loop's liveness is read from the live process payload/i)
    expect(content).toMatch(/Neither liveness claim is read from a recorded pid/i)
  })
})
