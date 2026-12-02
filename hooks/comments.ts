// `images`: reference pictures attached to the comment, as paths relative to the folder whose file holds the line
// (`.scratch/preview-comments/<name>.png`), saved there by the overlay's route. `server`: the dev server's folder, from
// 0.5.0, when it is not that folder (a server started in a subfolder of it).
export type Comment = {
  at: string
  path: string
  selector: string
  text: string
  comment: string
  images?: string[]
  server?: string
}

// The only image paths passed on: files the route saves, in its own folder, so a line in the file can't point Claude
// at anything else on the machine.
const IMAGE = /^\.scratch\/preview-comments\/[\w-][\w.-]*\.(png|jpe?g|gif|webp)$/

// The lines past `offset`, parsed. A last line with no newline yet is still being written and waits. A file
// shorter than the offset was cleared or replaced, so it is read from the top.
export function take(file: string, offset: number): { fresh: Comment[]; offset: number } {
  const lines = file.split('\n')
  lines.pop()
  const from = lines.length < offset ? 0 : offset
  const fresh = lines.slice(from).flatMap(line => {
    try {
      return [JSON.parse(line) as Comment]
    } catch {
      return []
    }
  })
  return { fresh, offset: lines.length }
}

export function imagesOf(c: Comment): string[] {
  return Array.isArray(c.images) ? c.images.filter((p): p is string => typeof p === 'string' && IMAGE.test(p)) : []
}

// The prompt for `comments`, their images named by full path under `folder`: a plugin's prompt carries text only, so
// Claude opens each with Read. `isElsewhere`: `folder` is another checkout than the session's (a worktree it reads for
// nobody else), so the prompt names it, and Claude knows which copy of the code the page runs.
export function promptFor(comments: Comment[], folder: string, isElsewhere = false): string {
  const items = comments.map(c => {
    const quoted = c.text ? ` ("${c.text}")` : ''
    const images = imagesOf(c)
    const said = c.comment.trim() ? c.comment.replace(/\n/g, '\n  ') : '(no text: see the images)'
    const attached = images.length
      ? `\n  Reference image${images.length > 1 ? 's' : ''} (open with Read):\n${images.map(p => `  - ${folder}/${p}`).join('\n')}`
      : ''
    const server = typeof c.server === 'string' && c.server !== folder ? ` (dev server in ${c.server})` : ''
    return `- On \`${c.path}\`${server}, element \`${c.selector}\`${quoted}:\n  ${said}${attached}`
  })
  const heading = comments.length > 1 ? 'Preview comments' : 'Preview comment'
  const where = isElsewhere ? ` running in ${folder}` : ''
  return `[${heading} from the dev server overlay${where}]\n\n${items.join('\n\n')}`
}
