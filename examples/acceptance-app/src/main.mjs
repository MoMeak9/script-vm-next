// Representative application entry for the acceptance matrix. Original work,
// Apache-2.0. The modules stay ordinary ES modules: no pre-transpilation.
import { createCounter } from './counter.mjs'
import { summarize } from './events.mjs'
import { raceRequests } from './race.mjs'
import { cycleValue } from './cycle-a.mjs'

export function compute(records) {
  return summarize(records)
}

export async function run() {
  const counter = createCounter(2)
  counter.add(3).add(4)
  const summary = summarize([
    { name: 'alpha', amount: 2 },
    { name: 'beta', amount: 5 },
    { name: 'gamma', amount: 7 },
  ])
  const race = await raceRequests()
  const { label } = await import('./lazy.mjs')
  return {
    counter: counter.total,
    counterInstances: counter.constructor.instances,
    summary,
    race,
    cycle: cycleValue(),
    lazy: label(),
  }
}

export default run
