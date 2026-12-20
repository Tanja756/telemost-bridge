/**
 * Split one assistant answer into messenger-sized parts.
 *
 * Splits on paragraph boundaries first, then lines, then spaces, and only
 * hard-cuts a single unbreakable run. Every returned part is non-empty and no
 * longer than the configured limit.
 */

/**
 * Put the configured marker in front of one outgoing message. The bridge uses
 * it to make every reply visibly its own (an emoji), including each part of a
 * split answer and messages the agent sends on its own initiative.
 */
export function prefixBody(body, prefix) {
  const marker = typeof prefix === 'string' ? prefix.trim() : ''
  return marker ? `${marker} ${body}` : body
}

export function splitForMessenger(text, maxChars) {
  const limit = Math.max(200, Math.floor(Number(maxChars)) || 3800)
  const clean = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (!clean) return []
  if (clean.length <= limit) return [clean]

  const chunks = []
  let current = ''
  const flush = () => {
    if (current) chunks.push(current)
    current = ''
  }

  for (const block of clean.split(/\n{2,}/)) {
    const merged = current ? `${current}\n\n${block}` : block
    if (merged.length <= limit) {
      current = merged
      continue
    }
    flush()
    if (block.length <= limit) {
      current = block
      continue
    }
    for (const piece of splitBlock(block, limit)) chunks.push(piece)
  }
  flush()
  return chunks.filter((part) => part.length > 0)
}

function splitBlock(block, limit) {
  const out = []
  let current = ''
  const flush = () => {
    if (current) out.push(current)
    current = ''
  }
  for (const line of block.split('\n')) {
    const merged = current ? `${current}\n${line}` : line
    if (merged.length <= limit) {
      current = merged
      continue
    }
    flush()
    if (line.length <= limit) {
      current = line
      continue
    }
    let rest = line
    while (rest.length > limit) {
      let cut = rest.lastIndexOf(' ', limit)
      if (cut < limit * 0.5) cut = limit
      out.push(rest.slice(0, cut))
      rest = rest.slice(cut).replace(/^\s+/, '')
    }
    current = rest
  }
  flush()
  return out
}
