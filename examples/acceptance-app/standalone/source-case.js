// Standalone script used by the source API entry. Equivalent to the
// import-free part of src/main.mjs; original work, Apache-2.0.
class Counter {
  static instances = 0
  #total

  constructor(start) {
    this.#total = start
    Counter.instances += 1
  }

  add(amount) {
    this.#total += amount
    return this
  }

  get total() {
    return this.#total
  }
}

function summarize(records) {
  const amounts = []
  const names = []
  records.forEach((record, index) => {
    const decorate = callback => callback({ ...record, index, amount: record.amount * (index + 1) })
    decorate(entry => {
      Object.entries(entry).forEach(([key, value]) => {
        if (key === 'amount') amounts.push(value)
        if (key === 'name') names.push(String(value).toUpperCase())
      })
    })
  })
  return { amounts, names, total: amounts.reduce((sum, value) => sum + value, 0) }
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

async function request(name, milliseconds, fail = false) {
  await delay(milliseconds)
  if (fail) throw new Error(name)
  return { name, milliseconds }
}

async function raceRequests() {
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

async function main() {
  const counter = new Counter(2)
  counter.add(3).add(4)
  const summary = summarize([
    { name: 'alpha', amount: 2 },
    { name: 'beta', amount: 5 },
    { name: 'gamma', amount: 7 },
  ])
  const race = await raceRequests()
  globalThis.__acceptanceResult = {
    counter: counter.total,
    counterInstances: Counter.instances,
    summary,
    race,
  }
}

main()
