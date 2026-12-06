import type { UnpluginInstance } from 'unplugin'
import { unplugin, type FilterPattern, type ScriptVmPluginOptions } from './unplugin'

export type { FilterPattern, ScriptVmPluginOptions }

/** Vite plugin: virtualize the configured disk entries with script-vm-next. */
export const scriptVmNext: UnpluginInstance<ScriptVmPluginOptions, false>['vite'] = unplugin.vite

export default scriptVmNext
