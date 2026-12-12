// Native control for the acceptance fixture: executes the original modules and
// prints the fixed expected result as one JSON line.
import run from './src/main.mjs'

console.log(JSON.stringify(await run()))
