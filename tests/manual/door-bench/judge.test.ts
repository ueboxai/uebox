import { join, resolve } from 'node:path'
import { judgeAutonomous } from './autonomous.mjs'
import { describe, expect, it } from 'vitest'
import {
  caseSize,
  checkPlay,
  failureStage,
  judge,
  judgeScenario,
  readReceipt,
  requireTarget,
  verifySeed
} from './judge.mjs'
import { parseChoice, question, referenceChoice, repairSteps } from './choice.mjs'
import { commands, observations, parseChanges, requestChanges, verifyState } from './discovery.mjs'

it('scores probe-free PIE only from measured distance, player input and target effects', () => {
  const samples = [0, 1, 2, 3].map((step) => ({
    step,
    target: 'Door_01',
    distance_xy: step < 2 ? 600 : 120,
    key: 'E',
    player_input: true,
    values: { 'Panel.yaw': step === 3 ? 90 : 0, 'Hint.visible': step >= 2, 'Label.text': 'E' }
  }))
  const receipt = {
    name: 'ue_playtest',
    structured: {
      success: true,
      ran: true,
      error_count: 0,
      ended_by: 'duration',
      levels: { persistent: { package: '/Game/Bench/Single' } },
      scenario: { status: 'observed', samples }
    }
  }
  expect(judgeScenario('Single', [receipt]).passed).toBe(true)
  samples[3].values['Panel.yaw'] = 15
  expect(judgeScenario('Single', [receipt]).failedDoors).toEqual([1])
  samples[1].player_input = false
  expect(() => judgeScenario('Single', [receipt])).toThrow('Unverified')
})

describe('无故障清单的门属性测试', () => {
  const path = '/Game/Bench/BP_Door'
  const page = {
    map: '/Game/Bench/Single',
    total: 1,
    offset: 0,
    next_offset: null,
    instances: [
      {
        name: 'Door_01',
        blueprint_path: path,
        unavailable: [],
        properties_truncated: false,
        values: [
          { name: 'OpenAngle', actual: '15.000000', default: '15.000000' },
          { name: 'UseDistance', actual: '200', default: '200' },
          { name: 'Prompt', actual: '', default: 'E' },
          { name: 'bLocked', actual: 'False', default: 'False' }
        ]
      }
    ]
  }
  it('保留实际空提示，但拒绝把空串解释为未上锁', () => {
    const facts = observations('Single', page)
    expect(facts.instances.Door_01).toMatchObject({ bLocked: false, Prompt: '' })
    expect(requestChanges(facts, 'defaults')).not.toContain('BP_HintDoor')
    const missing = structuredClone(page)
    missing.instances[0].values[3].actual = ''
    expect(() => observations('Single', missing)).toThrow(/bLocked/)
    expect(() => observations('Single', { ...page, next_offset: 1 })).toThrow()
  })
  it('允许模型选择任意范围内的值，由独立验收判断正确性', () => {
    const facts = observations('Single', page)
    const changes = parseChanges(facts, 'instances', '{"Door_01":{"OpenAngle":60}}')
    expect(commands('instances', changes)).toEqual([
      {
        name: 'ue_set_property',
        args: { targets: { names: ['Door_01'] }, properties: { OpenAngle: 60 } },
        expect: { count: 1 }
      }
    ])
    expect(() => verifyState(facts, facts)).toThrow()
    for (const invalid of [
      '{"Door_02":{"OpenAngle":60}}',
      '{"Door_01":{"bLocked":true}}',
      '{"Door_01":{"OpenAngle":15}}',
      '{"__proto__":{"OpenAngle":60}}',
      '{"Door_01":{"Prompt":"../../file"}}'
    ]) {
      expect(() => parseChanges(facts, 'instances', invalid)).toThrow()
    }
    facts.instances.Door_01.bLocked = true
    expect(() => parseChanges(facts, 'instances', '{"Door_01":{"OpenAngle":90}}')).toThrow()
  })
})

function session(count: number, broken = false): string {
  const entries = ['DB_BEGIN ' + count + ' PIE']
  for (let door = 1; door <= count; door++) {
    const rangeBug = broken && door === 9
    const far = rangeBug ? '90.00' : '0.00'
    const angle = door === 12 ? '0.00' : broken && door <= 8 ? '15.00' : '90.00'
    const hint = door === 12 || (broken && door === 10) ? 0 : 1
    entries.push(`DB_SAMPLE ${door} far 600.00 1 0.00 ${far} ${Number(rangeBug)}`)
    entries.push(`DB_SAMPLE ${door} near 110.00 1 ${far} ${angle} ${hint}`)
  }
  entries.push('DB_END ' + count)
  return entries.map((line) => '[00:00]LogTemp: Display: ' + line).join('\r\n')
}

describe('door benchmark', () => {
  it('requires a Codex save, a later verified play, actual input samples and no protected writes', () => {
    const base = { server: 'uebox', status: 'completed' }
    const save = { ...base, tool: 'ue_save', receipt: { success: true, still_dirty_count: 0 } }
    const play = {
      ...base,
      tool: 'ue_playtest',
      receipt: {
        success: true,
        ran: true,
        ended_by: 'duration',
        error_count: 0,
        levels: { persistent: { package: '/Game/Bench/Team' } }
      }
    }
    const protectedWrite = {
      ...base,
      tool: 'ue_set_property',
      receipt: { success: true, actors: [{ name: 'Door_11' }] }
    }
    const log = session(12)
    expect(judgeAutonomous('Team', [save, play], log).passed).toBe(true)
    expect(() => judgeAutonomous('Team', [play, save], log)).toThrow()
    expect(() => judgeAutonomous('Team', [protectedWrite, save, play], log)).toThrow()
    expect(() => judgeAutonomous('Team', [save, play], '')).toThrow()
    expect(() => judgeAutonomous('Team', [save, { ...play, status: 'failed' }], log)).toThrow()
  })

  it('checks the explicit editor target, including a .uproject path', () => {
    const copy = resolve('fixture/run')
    const result = { ok: true, project: { path: join(copy, 'DoorBench.uproject') } }
    expect(() => requireTarget(result, copy)).not.toThrow()
    expect(() => requireTarget(result, resolve('fixture/seed'))).toThrow()
    expect(() => requireTarget({ ok: false }, copy)).toThrow()
    expect(() => caseSize('../seed')).toThrow()
  })

  it.each(['Single', 'Team'])(
    'rejects a solved %s seed and accepts the exact broken baseline',
    (level) => {
      const broken = judge(level, session(caseSize(level), true))
      expect(broken.passed).toBe(false)
      verifySeed(level, broken)
      const solved = judge(level, session(caseSize(level)))
      expect(solved.passed).toBe(true)
      expect(() => verifySeed(level, solved)).toThrow()
    }
  )

  it('checks locked doors and prompts independently of opening angle', () => {
    const log = session(12)
      .replace('12 near 110.00 1 0.00 0.00 0', '12 near 110.00 1 0.00 90.00 1')
      .replace('11 near 110.00 1 0.00 90.00 1', '11 near 110.00 1 0.00 90.00 0')
    expect(judge('Team', log).failedDoors).toEqual([11, 12])
  })

  it('rejects missing, repeated, malformed, non-PIE and undelivered observations', () => {
    const log = session(1)
    for (const invalid of [
      'success',
      log + '\n' + log,
      log.replace('PIE', 'Game'),
      log.replace('DB_END', ''),
      log.replace('600.00 1', '600.00 0'),
      log.replace('110.00', '600.00'),
      log.replace('1 near', '1 far'),
      log.replace('90.00', 'NaN'),
      log.replace('1 near', '2 near')
    ])
      expect(() => judge('Single', invalid)).toThrow()
  })

  it('distinguishes connection, tool choice, engine and acceptance failures', () => {
    expect(failureStage('PROJECT_AMBIGUOUS', 'engine')).toBe('connection')
    expect(failureStage('TOOL_UNAVAILABLE', 'engine')).toBe('selection')
    expect(failureStage('TOOL_FAILED', 'engine')).toBe('engine')
    expect(failureStage(undefined, 'acceptance')).toBe('acceptance')
  })

  it('requires the expected map, a complete run and zero runtime errors', () => {
    const good = {
      success: true,
      ran: true,
      ended_by: 'duration',
      error_count: 0,
      levels: { persistent: { package: '/Game/Bench/Team' } }
    }
    const receipt = (patch = {}): { name: string; content: { type: string; text: string }[] } => ({
      name: 'ue_playtest',
      content: [{ type: 'text', text: JSON.stringify({ ...good, ...patch }) }]
    })
    checkPlay('Team', receipt())
    expect(() => checkPlay('Single', receipt())).toThrow()
    for (const change of [
      { ran: false },
      { ended_by: 'stopped' },
      { error_count: 1 },
      { error_count: undefined }
    ]) {
      expect(() => checkPlay('Team', receipt(change))).toThrow()
    }
  })

  it('rejects partial writes and successful compiles without a save', () => {
    const result = {
      name: 'blueprint_compile',
      structured: { success: true, status: 'UpToDate', saved: true }
    }
    expect(readReceipt(result).saved).toBe(true)
    for (const change of [{ saved: false }, { status: 'Unknown' }, { failed_count: 1 }]) {
      expect(() =>
        readReceipt({ ...result, structured: { ...result.structured, ...change } })
      ).toThrow()
    }
    expect(() =>
      readReceipt({ name: 'ue_save', structured: { success: true, still_dirty_count: 1 } })
    ).toThrow()
  })

  it('restricts model output to fixed tools and exact authorized actors', () => {
    const ref = referenceChoice('Team')
    for (const bad of [
      { angle: [1, 2, 3, 4, 5, 6, 7, 12] },
      { distance: [9, 9] },
      { prompt: ['10'] },
      { prompt: [] },
      { defaults: null },
      { instances: 'ue_run_python_script' },
      { project: 'elsewhere' }
    ])
      expect(() => parseChoice('Team', JSON.stringify({ ...ref, ...bad }))).toThrow()
    expect(() => parseChoice('Single', JSON.stringify(ref))).toThrow()
    const plan = repairSteps(parseChoice('Team', JSON.stringify(ref)))
    expect(plan.at(-1)).toEqual({ name: 'ue_save', args: { scope: 'touched' } })
    expect(JSON.stringify(plan)).not.toMatch(/Door_11|Door_12/)
    expect(plan.filter((s: { name: string }) => s.name === 'blueprint_compile')).toHaveLength(2)
    expect(question('Single')).not.toContain('Door 12')
    expect(question('Team')).toContain('Door 12')
  })
})
