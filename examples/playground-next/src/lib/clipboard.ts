// Copy text: async Clipboard API, falling back to a hidden textarea + execCommand.
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const tmp = document.createElement('textarea')
    tmp.value = text
    tmp.setAttribute('readonly', '')
    tmp.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
    document.body.append(tmp)
    tmp.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    tmp.remove()
    return ok
  }
}
