import type { UnpluginInstance } from 'unplugin'
import { unplugin, type FilterPattern, type ScriptVmPluginOptions } from './unplugin'

export type { FilterPattern, ScriptVmPluginOptions }

/** Rollup plugin: virtualize the selected disk entries with script-vm-next. */
export const scriptVmNext: UnpluginInstance<ScriptVmPluginOptions, false>['rollup'] = unplugin.rollup

export default scriptVmNext
