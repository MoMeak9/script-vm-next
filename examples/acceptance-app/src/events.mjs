// Nested callbacks and object operations used by the acceptance fixture.
// Original work, Apache-2.0.
export function summarize(records) {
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
  return {
    amounts,
    names,
    total: amounts.reduce((sum, value) => sum + value, 0),
  }
}
