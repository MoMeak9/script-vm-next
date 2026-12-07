import type { UnpluginInstance } from 'unplugin'
import { unplugin, type FilterPattern, type ScriptVmPluginOptions } from './unplugin'

export type { FilterPattern, ScriptVmPluginOptions }

/** Rspack plugin: virtualize the selected disk entries with script-vm-next. */
export const scriptVmNext: UnpluginInstance<ScriptVmPluginOptions, false>['rspack'] = unplugin.rspack

export default scriptVmNext
