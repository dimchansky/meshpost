// Stable per-person colours: hashed from the verified device identity when known, so a person
// keeps their colour across reconnects, else from the session peer id.

const light = ['#1d4ed8', '#6d28d9', '#be185d', '#b45309', '#0e7490', '#4338ca', '#15803d']
const dark = ['#7cc0ff', '#c4b5fd', '#f9a8d4', '#fdba74', '#5eead4', '#a5b4fc', '#86efac']

export function colorForKey(key: string, theme: 'light' | 'dark'): string {
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  const palette = theme === 'dark' ? dark : light
  return palette[hash % palette.length]!
}
