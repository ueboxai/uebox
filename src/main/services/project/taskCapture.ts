import { AsyncLocalStorage } from 'node:async_hooks'

export const taskTurn = new AsyncLocalStorage<string>()
export const skyOperation = new AsyncLocalStorage<{ id: string; connectionId: string }>()

// A capture is per tool call, not global. Other clients and background RPCs must
// not contribute writes to the same receipt.
export const taskCapture = new AsyncLocalStorage<{
  id: string
  owner: string
  connectionId: string
  /** Local vault files created exclusively by this call, outside UE's save hooks. */
  created?: { path: string; backup: string; after: string }[]
}>()

// Synchronous package saves and explicitly checkpointed file writers only.
// cmd.run_python executes synchronously on the editor thread. Keep its dirty
// packages in the same task, including edits to already placed Blueprint instances.
// File IO outside the UE save hooks and deferred Python callbacks remain uncovered.
const fileTools = new Set([
  'ue_run_python_script',
  'ue_library_import',
  'cpp_add_class',
  'level_organize_actors',
  'ue_save',
  'ue_save_level',
  'ue_new_level',
  'ue_set_property',
  'ue_set_transform',
  'ue_spawn_actor',
  'ue_replace_mesh_actors',
  'ue_destroy_actor',
  'ue_set_config',
  'ue_set_level_streaming',
  'ue_input_add_mapping',
  'ue_datatable_edit'
])
export function capturesSavedFiles(name: string): boolean {
  return (
    fileTools.has(name) ||
    /^(blueprint|material|widget|sequence|landscape|pcg|mesh|anim)_/.test(name)
  )
}
