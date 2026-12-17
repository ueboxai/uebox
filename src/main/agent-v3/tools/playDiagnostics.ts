import { z } from 'zod'
import { defineTool } from './defineTool'

export const playDiagnosticsTool = defineTool({
  name: 'ue_diagnostics',
  namespace: 'ue.system',
  risk: 'safe',
  concurrency: 'parallel',
  description:
    'Codex repair evidence for the bound workspace, including after a UE disconnect. Automatically baselines the editor log at the first play, edit or compile in this turn. Shows prior vs newly observed errors and warnings, crash report folders, latest compiler or PIE issues and previous run of the same tool. Absence of new log lines does not prove a fix. Compile affected assets and rerun the same ue_playtest scenario.',
  input: z.object({}).strict(),
  execute: async () => {
    const { readDiagnostics } = await import('../../services/project/playDiagnostics')
    const details = await readDiagnostics()
    return { text: JSON.stringify(details), details }
  }
})
