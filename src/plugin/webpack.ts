import type { UnpluginInstance } from 'unplugin'
import { unplugin, type FilterPattern, type ScriptVmPluginOptions } from './unplugin'

export type { FilterPattern, ScriptVmPluginOptions }

/** webpack plugin: virtualize the selected disk entries with script-vm-next. */
export const scriptVmNext: UnpluginInstance<ScriptVmPluginOptions, false>['webpack'] = unplugin.webpack

export default scriptVmNext
