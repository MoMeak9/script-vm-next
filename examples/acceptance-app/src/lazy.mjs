// Lazy chunk loaded through a literal dynamic import. Original work,
// Apache-2.0.
const weights = [1, 2, 3]

export function label() {
  return `lazy-${weights.reduce((sum, value) => sum + value, 0)}`
}

export default label
