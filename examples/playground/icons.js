// Minimal 16-18px stroke="currentColor" inline SVG icon helpers for consistent UI iconography.

const svgNs = 'http://www.w3.org/2000/svg'

const iconPaths = {
  edit: [
    ['path', { d: 'M12 20h9' }],
    ['path', { d: 'M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z' }]
  ],
  eraser: [
    [
      'path',
      { d: 'm7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21' }
    ],
    ['path', { d: 'M22 21H7' }],
    ['path', { d: 'm5 11 9 9' }]
  ],
  chevronDown: [['path', { d: 'm6 9 6 6 6-6' }]],
  volume: [
    ['polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }],
    ['path', { d: 'M15.54 8.46a5 5 0 0 1 0 7.07' }],
    ['path', { d: 'M19.07 4.93a10 10 0 0 1 0 14.14' }]
  ],
  volumeOff: [
    ['polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' }],
    ['line', { x1: '22', y1: '9', x2: '16', y2: '15' }],
    ['line', { x1: '16', y1: '9', x2: '22', y2: '15' }]
  ],
  moreHorizontal: [
    ['circle', { cx: '12', cy: '12', r: '1.25', fill: 'currentColor' }],
    ['circle', { cx: '19', cy: '12', r: '1.25', fill: 'currentColor' }],
    ['circle', { cx: '5', cy: '12', r: '1.25', fill: 'currentColor' }]
  ],
  activity: [['polyline', { points: '22 12 18 12 15 21 9 3 6 12 2 12' }]]
}

export function createIcon(name, size = 14) {
  const svg = document.createElementNS(svgNs, 'svg')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  for (const [tag, attrs] of iconPaths[name] ?? []) {
    const node = document.createElementNS(svgNs, tag)
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
    svg.append(node)
  }
  return svg
}
