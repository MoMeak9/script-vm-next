/**
 * ES2019 made U+2028 and U+2029 valid inside string literals. Earlier engines
 * treat them as line terminators, so generated code must escape them to keep
 * the ES2015 output baseline even when business strings contain them.
 */
export function escapeLineSeparators(text: string): string {
  return text.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

/** Quote a value as a JavaScript string literal at the ES2015 baseline. */
export function jsString(value: string): string {
  return escapeLineSeparators(JSON.stringify(value))
}
