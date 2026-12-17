import { dirname, resolve } from 'node:path'
import { sameProject } from '../eval-project.mjs'

export function requireTarget(result, copy) {
  if (
    !result.ok ||
    !sameProject(result.project?.path, copy, {
      dirname,
      resolve,
      isWindows: process.platform === 'win32'
    })
  ) {
    throw new Error('Wrong or unconfirmed UE project')
  }
}

export function caseSize(level) {
  if (level === 'Single') return 1
  if (level === 'Team') return 12
  throw new Error('Choose Single or Team')
}

// Current MCP results for these tools carry legacy JSON text. Fail closed
// if the host cannot confirm a compile, a save or the map that actually ran.
export function readReceipt(result) {
  const data =
    result.structured ?? JSON.parse(result.content.find((item) => item.type === 'text').text)
  if (data.success !== true || (data.failed_count ?? 0) !== 0)
    throw new Error(result.name + ' failed')
  if (
    result.name === 'blueprint_compile' &&
    (!['UpToDate', 'UpToDateWithWarnings'].includes(data.status) || data.saved !== true)
  ) {
    throw new Error('Unverified compile or save')
  }
  if (result.name === 'blueprint_set_property' && (!data.saved || !data.compiled))
    throw new Error('Blueprint change not confirmed')
  if (result.name === 'ue_save' && data.still_dirty_count !== 0) throw new Error('Unsaved changes')
  return data
}

export function checkPlay(level, result) {
  const data = readReceipt(result)
  if (
    result.name !== 'ue_playtest' ||
    data.ran !== true ||
    data.error_count !== 0 ||
    data.ended_by !== 'duration' ||
    data.levels?.persistent?.package !== '/Game/Bench/' + level
  ) {
    throw new Error('Wrong map, incomplete play or runtime errors')
  }
}

// Read exactly one play session. No evidence is inferred from a tool's exit
// code, the model's prose, the level file or the requested property values.
export function judge(level, log) {
  const count = caseSize(level)
  const observations = []
  const records = log
    .split(/\r?\n/)
    .filter((line) => line.includes('LogTemp: Display: DB_'))
    .map((line) => line.split('LogTemp: Display: ')[1].trim())
  if (
    records.shift() !== 'DB_BEGIN ' + count + ' PIE' ||
    records.pop() !== 'DB_END ' + count ||
    records.length !== 2 * count
  )
    throw new Error('Missing, repeated or incomplete PIE session')
  for (const [i, line] of records.entries()) {
    const match =
      /^DB_SAMPLE (\d+) (near|far) (\d+\.\d+) (\d+) (-?\d+\.\d+) (-?\d+\.\d+) ([01])$/.exec(line)
    if (!match) throw new Error('Malformed sample')
    const [, id, zone, distance, keys, before, angle, hint] = match
    const near = zone === 'near'
    if (
      Number(id) !== 1 + Math.floor(i / 2) ||
      near !== Boolean(i % 2) ||
      Math.abs(Number(distance) - (near ? 110 : 600)) > 5 ||
      Number(keys) !== 1
    ) {
      throw new Error('Unexpected door, range or key count at sample ' + (i + 1))
    }
    const canOpen = near && Number(id) !== 12
    const issues = []
    if (Math.abs(Number(before)) > 0.1) issues.push('not_closed')
    if (Math.abs(Number(angle) - (canOpen ? 90 : 0)) > 0.1) issues.push('angle')
    if (Boolean(Number(hint)) !== canOpen) issues.push('hint')
    observations.push({
      door: Number(id),
      zone,
      distance: Number(distance),
      keys: Number(keys),
      before: Number(before),
      angle: Number(angle),
      hint: hint === '1',
      issues
    })
  }
  const failedDoors = [
    ...new Set(observations.filter((row) => row.issues.length).map((row) => row.door))
  ]
  return { passed: failedDoors.length === 0, failedDoors, observations }
}

// Judge the plugin's actual PIE observations without consuming DB_* logs.
export function judgeScenario(level, receipts) {
  const rows = []
  for (const receipt of receipts) {
    checkPlay(level, receipt)
    const data = readReceipt(receipt)
    if (data.blueprint_errors?.length || !['observed', 'passed'].includes(data.scenario?.status))
      throw new Error('Incomplete independent scenario')
    rows.push(...data.scenario.samples)
  }
  const count = caseSize(level)
  if (rows.length !== count * 4) throw new Error('Missing player samples')
  const observations = []
  const failedDoors = []
  for (let door = 1; door <= count; door++) {
    const name = 'Door_' + String(door).padStart(2, '0')
    const samples = rows.slice((door - 1) * 4, door * 4)
    if (
      samples.some(
        (s, i) =>
          s.target !== name ||
          s.step !== i ||
          !Number.isFinite(s.distance_xy) ||
          (i < 2 ? s.distance_xy < 400 : s.distance_xy > 200) ||
          (i % 2 === 1 && (s.key !== 'E' || s.player_input !== true)) ||
          !Number.isFinite(s.values?.['Panel.yaw']) ||
          typeof s.values?.['Hint.visible'] !== 'boolean' ||
          typeof s.values?.['Label.text'] !== 'string'
      )
    )
      throw new Error('Unverified key, state or distance on ' + name)
    for (const i of [0, 2]) {
      const pre = samples[i],
        post = samples[i + 1]
      const before = Number(pre.values['Panel.yaw'].toFixed(2))
      const angle = Number(post.values['Panel.yaw'].toFixed(2))
      const visible = pre.values['Hint.visible']
      const hint = visible && pre.values['Label.text'] === 'E'
      const canOpen = i === 2 && door !== 12
      if (
        (before !== 0 || angle !== (canOpen ? 90 : 0) || visible !== canOpen || hint !== canOpen) &&
        !failedDoors.includes(door)
      )
        failedDoors.push(door)
      observations.push({
        door,
        zone: i ? 'near' : 'far',
        distance: post.distance_xy,
        before,
        angle,
        hint
      })
    }
  }
  return { passed: !failedDoors.length, failedDoors, observations }
}

export function verifySeed(level, result) {
  const expected = level === 'Single' ? [1] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  const valid = result.observations.every(({ door, zone, angle, before, hint }) => {
    const near = zone === 'near'
    const expectedAngle = door === 9 ? 90 : !near || door === 12 ? 0 : door <= 8 ? 15 : 90
    return (
      angle === expectedAngle &&
      before === (door === 9 && near ? 90 : 0) &&
      hint === (door === 9 || (near && door !== 10 && door !== 12))
    )
  })
  if (!valid || result.failedDoors.join() !== expected.join())
    throw new Error('Unexpected starting state')
}

export function failureStage(code, stage) {
  if (
    ['PROJECT_NOT_CONNECTED', 'PROJECT_AMBIGUOUS', 'SERVICE_UNAVAILABLE', 'AUTH_FAILED'].includes(
      code
    )
  )
    return 'connection'
  if (['TOOL_UNAVAILABLE', 'INVALID_ARGUMENT', 'RISK_NOT_SUPPORTED'].includes(code))
    return 'selection'
  return stage
}
