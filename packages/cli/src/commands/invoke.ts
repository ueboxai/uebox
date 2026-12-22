/** 单步和批处理共用一次权限判定、一个工程目标和一个总期限。 */
import { isDeepStrictEqual } from 'node:util'
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'

import { failure, success, type BatchReport, type Envelope, type StepResult } from '../envelope.js'
import { toUeboxError, UeboxError } from '../errors.js'
import type { ResolvedProject } from '../project.js'
import * as runtime from '../runtime.js'
import { readToolArgs, type ArgsInput } from '../toolArgs.js'
import { requireSupported, type CatalogTool } from '../tools.js'
import type { ToolsOptions } from './tools.js'

const MAX_STEPS = 64

interface Step {
  name: string
  args: Record<string, unknown>
  expect?: Record<string, unknown>
}

type InvokeOptions = ToolsOptions &
  ArgsInput & {
    project?: string
    dryRun: boolean
  } & ({ batch: true } | { batch: false; name: string })

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseBatch(input: Record<string, unknown>): Step[] {
  const steps = input.steps
  if (
    Object.keys(input).length !== 1 ||
    !Array.isArray(steps) ||
    !steps.length ||
    steps.length > MAX_STEPS
  ) {
    throw new UeboxError(
      'INVALID_ARGUMENT',
      `tools batch 需要只含 steps 数组的对象，支持 1–${MAX_STEPS} 步。`,
      '用 --args-file 传入计划，例如 {"steps":[{"name":"ue_get_selection"}]}'
    )
  }
  return steps.map((step, index) => {
    if (
      !isObject(step) ||
      Object.keys(step).some((key) => !['name', 'args', 'expect'].includes(key)) ||
      typeof step.name !== 'string' ||
      !step.name.trim() ||
      (step.args !== undefined && !isObject(step.args)) ||
      (step.expect !== undefined && (!isObject(step.expect) || !Object.keys(step.expect).length))
    ) {
      throw new UeboxError(
        'INVALID_ARGUMENT',
        `第 ${index + 1} 步需要工具名 name，可选 args 对象和非空 expect 对象。权限和目标由命令行指定。`
      )
    }
    return { name: step.name, args: step.args ?? {}, expect: step.expect }
  })
}

/** 用随 SDK 发布的校验器读本次清单。每个工具独立编译，避免同名 $id 复用错 schema。 */
function validate(
  tool: CatalogTool,
  args: Step['args'],
  validators: Map<string, JsonSchemaValidator<unknown>>
): void {
  let result
  try {
    let check = validators.get(tool.name)
    if (!check) {
      check = new AjvJsonSchemaValidator().getValidator(tool.inputSchema as JsonSchemaType)
      validators.set(tool.name, check)
    }
    result = check(args)
  } catch {
    throw new UeboxError('INCOMPATIBLE_SERVER', `无法校验 ${tool.name} 的输入定义，未执行。`)
  }
  if (!result.valid) {
    throw new UeboxError(
      'INVALID_ARGUMENT',
      `${tool.name} 参数不符合输入定义。\n${result.errorMessage}`,
      `用 uebox tools show ${tool.name} 查看当前参数。`
    )
  }
}

function batchFailure(
  error: unknown,
  steps: Step[],
  index: number,
  phase: BatchReport['phase'],
  results: StepResult[],
  project?: ResolvedProject
): Envelope {
  const failed = toUeboxError(error)
  const completed = phase === 'preflight' ? 0 : index
  const skipped = phase === 'preflight' ? steps.length : steps.length - index - 1
  const status =
    phase === 'preflight'
      ? '预检未通过，整批未执行'
      : `${completed} 步通过，1 步未通过，跳过 ${skipped} 步`
  return failure({
    project,
    code: failed.code,
    message: `${status}。第 ${index + 1} 步 ${steps[index].name}，${failed.message}`,
    hint: failed.hint,
    execution:
      phase === 'preflight'
        ? 'not_started'
        : completed > 0 && failed.execution === 'not_started'
          ? 'failed'
          : failed.execution,
    batch: { phase, completed, stoppedAt: index + 1, skipped, results },
    warnings: phase === 'preflight' ? [] : ['已执行的操作不会自动回滚。请核实现场，不要整批重发。']
  })
}

export async function runToolsInvoke(options: InvokeOptions): Promise<Envelope> {
  const input = await readToolArgs(options)
  const steps: Step[] = options.batch ? parseBatch(input) : [{ name: options.name, args: input }]
  const rt = await runtime.open(options)
  try {
    const catalog = await runtime.catalog(rt)
    const validators = new Map<string, JsonSchemaValidator<unknown>>()
    const plan = []
    // 后面步骤的权限、工具名、参数有误，也不能先做了前面的改动。
    for (const [index, step] of steps.entries()) {
      try {
        const tool = requireSupported(catalog, step.name, options.dryRun || options.allowWrite)
        if (step.expect && tool.meta.structuredResult === false) {
          throw new UeboxError(
            'INVALID_ARGUMENT',
            `${step.name} 不提供结构化回执，无法核对 expect。`,
            '用 tools show 查看回执支持情况，或增加一次只读查询核对写入结果。'
          )
        }
        // 会话体检默认只读，但显式要求重开崩溃的编辑器会启动进程。
        const relaunch =
          tool.name === 'ue_session_health' && step.args.relaunch_crashed_editor === true
        if (relaunch && !options.dryRun && !options.allowWrite) {
          throw new UeboxError('RISK_NOT_SUPPORTED', '重开崩溃的编辑器需要 --allow-write。')
        }
        // 保留普通单步原样转发的契约。批处理及预检必须能检查完整的输入。
        if (options.batch || options.dryRun) validate(tool, step.args, validators)
        plan.push({
          name: tool.name,
          namespace: tool.meta.namespace,
          risk: tool.meta.risk,
          projectScoped: tool.meta.projectScoped,
          requiresAllowWrite: tool.write || relaunch,
          checks: Object.keys(step.expect ?? {})
        })
      } catch (error) {
        if (!options.batch) throw error
        return batchFailure(error, steps, index, 'preflight', [])
      }
    }

    // Sculta can preview offline. When the caller selects a project (or a batch imports
    // into one), keep its editable source with that project instead of Documents.
    if (options.project || plan.some((step) => step.name === 'ue_import_sculta')) {
      for (const step of plan) {
        if (step.name === 'sculta_model') step.projectScoped = true
      }
    }
    const target = plan.findIndex((step) => step.projectScoped)
    let project: ResolvedProject | undefined
    if (target !== -1) {
      try {
        project = await runtime.targetProject(rt, options.project, catalog)
      } catch (error) {
        if (!options.batch) throw error
        return batchFailure(error, steps, target, 'preflight', [])
      }
    }

    if (options.dryRun) {
      return success({
        project,
        data: {
          dryRun: true,
          requiresAllowWrite: plan.some((step) => step.requiresAllowWrite),
          steps: plan
        },
        warnings: ['仅检查清单、参数定义和目标。未执行计划中的工具，未验证现场结果。']
      })
    }

    const results: StepResult[] = []
    for (const [index, step] of steps.entries()) {
      const action = plan[index]
      let result: runtime.ToolCallResult
      try {
        result = await runtime.callTool(
          rt,
          step.name,
          step.args,
          action.projectScoped ? project?.path : undefined
        )
      } catch (error) {
        if (options.batch) return batchFailure(error, steps, index, 'call', results, project)
        if (
          error instanceof UeboxError &&
          error.code === 'TIMEOUT' &&
          action.requiresAllowWrite &&
          error.execution === 'unknown'
        ) {
          throw new UeboxError(
            'TIMEOUT',
            `${step.name} 的执行结局不明（请求已发出，未收到结果）。`,
            '不要直接重发。用 ue_content_search、project_list 或 ue_get_actor 先核实现场。',
            'unknown'
          )
        }
        throw error
      }
      const data = { structured: result.structuredContent ?? null, content: result.content ?? [] }
      if (!options.batch)
        return success({ project: project && { name: project.name, path: project.path }, data })
      results.push({ name: step.name, ...data })
      for (const [key, expected] of Object.entries(step.expect ?? {})) {
        if (
          !data.structured ||
          !Object.hasOwn(data.structured, key) ||
          !isDeepStrictEqual(data.structured[key], expected)
        ) {
          const error = new UeboxError(
            'TOOL_FAILED',
            `结构化结果的 ${key} 缺失或与预期不符。`,
            undefined,
            'failed'
          )
          return batchFailure(error, steps, index, 'expect', results, project)
        }
      }
    }
    return success({ project, data: { completed: results.length, results } })
  } finally {
    await rt.close()
  }
}
