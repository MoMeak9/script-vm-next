// Cyclic module A: imports B while B imports this module's live binding.
// Original work, Apache-2.0.
import { describeCycle, readVisits } from './cycle-b.mjs'

export let visits = 0

export function cycleValue() {
  visits += 1
  return `${describeCycle()}:${readVisits()}`
}
