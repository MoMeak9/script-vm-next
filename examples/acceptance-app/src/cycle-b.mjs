// Cyclic module B: reads A's exported binding only after initialization.
// Original work, Apache-2.0.
import { visits } from './cycle-a.mjs'

export function describeCycle() {
  return 'cycle-b'
}

export function readVisits() {
  return visits + 1
}
