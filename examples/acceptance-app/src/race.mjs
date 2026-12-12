// Deterministic asynchronous race and rejection handling. Original work,
// Apache-2.0.
function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

async function request(name, milliseconds, fail = false) {
  await delay(milliseconds)
  if (fail) throw new Error(name)
  return { name, milliseconds }
}

export async function raceRequests() {
  const order = []
  const slow = request('slow', 12).then(value => {
    order.push('slow')
    return value
  })
  const fast = request('fast', 2).then(value => {
    order.push('fast')
    return value
  })
  const winner = await Promise.race([slow, fast])
  const settled = await Promise.allSettled([slow, request('failure', 4, true)])
  return {
    winner: winner.name,
    order,
    statuses: settled.map(item => item.status),
    failure: settled[1].reason.message,
  }
}
