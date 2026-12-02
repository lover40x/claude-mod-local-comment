import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { promptFor, take } from './comments'
import {
  claim,
  colorFor,
  detailFor,
  isOld,
  type Me,
  moveTo,
  overlayOf,
  owns,
  release,
  statusFor,
  takeNew,
  updateOverlay,
  versionFor,
} from './register'

const line = (comment: string) =>
  JSON.stringify({ at: 't', path: '/dashboard', selector: 'main > h1', text: 'Overview', comment }) + '\n'

test('takes only the lines past the offset', async () => {
  const { fresh, offset } = take(line('a') + line('b'), 1)
  expect(fresh.map(c => c.comment)).toEqual(['b'])
  expect(offset).toBe(2)
})

test('leaves a half-written last line for the next read', async () => {
  const { fresh, offset } = take(line('a') + '{"at":', 0)
  expect(fresh.length).toBe(1)
  expect(offset).toBe(1)
})

test('reads from the top when the file was cleared', async () => {
  const { fresh } = take(line('new'), 5)
  expect(fresh.map(c => c.comment)).toEqual(['new'])
})

test('the prompt names the page, element and comment', async () => {
  const text = promptFor(take(line('Make this smaller'), 0).fresh, '/repo')
  expect(text).toContain('/dashboard')
  expect(text).toContain('main > h1')
  expect(text).toContain('Make this smaller')
  expect(text).not.toContain('Reference image')
})

test("the prompt names a comment's images by full path, and only the route's own files", async () => {
  const images = ['.scratch/preview-comments/a-1.png', '../secret.png', '/etc/passwd', '.scratch/preview-comments/../x.png', 7]
  const file = JSON.stringify({ at: 't', path: '/', selector: 'h1', text: '', comment: '', images }) + '\n'
  const text = promptFor(take(file, 0).fresh, '/repo')
  expect(text).toContain('Reference image (open with Read):\n  - /repo/.scratch/preview-comments/a-1.png')
  expect(text).toContain('(no text: see the images)')
  expect(text).not.toContain('secret')
  expect(text).not.toContain('passwd')
  expect(text).not.toContain('x.png')
})

// The plugin's store, which every session shares: the test's sessions share one `$` over it, and differ by who they
// are (`Me`) and the folder they read. Each call yields, as the engine's does.
const shared = (entries: Record<string, unknown> = {}) => {
  const map = new Map(Object.entries(entries))
  const store = {
    get: async (key: string) => (await null, map.get(key)),
    set: async (key: string, value: unknown) => void (await null, map.set(key, value)),
    delete: async (key: string) => void (await null, map.delete(key)),
  }
  return { store } as unknown as EngineInterface
}

const lines = (n: number, from = 0) => Array.from({ length: n }, (_, i) => line(`c${from + i}`)).join('')

// One 2-second tick of one session, as register.ts runs it: what it submits.
const tick = async ($: EngineInterface, me: Me, folder: string, file: string) =>
  (await owns($, me, folder)) ? (await takeNew($, me, folder, file)).map(c => c.comment) : []

test('a worktree and the main checkout never reset each other, so nothing is resent', async () => {
  const $ = shared()
  const main = { session: 'main', startedAt: 1 }
  const worktree = { session: 'wt', startedAt: 2 }
  let mainFile = lines(12)
  const sent: string[] = []
  for (let i = 0; i < 5; i++) {
    sent.push(...(await tick($, main, '/repo', mainFile)))
    sent.push(...(await tick($, worktree, '/repo/.claude/worktrees/x', lines(63))))
    if (i === 2) mainFile += line('new')
  }
  expect(sent).toEqual(['new'])
})

test('two sessions ticking at once in one folder send a comment once', async () => {
  const $ = shared()
  const a = { session: 'a', startedAt: 1 }
  const b = { session: 'b', startedAt: 2 }
  await Promise.all([tick($, a, '/repo', lines(3)), tick($, b, '/repo', lines(3))])
  const sent = await Promise.all([tick($, a, '/repo', lines(4)), tick($, b, '/repo', lines(4))])
  expect(sent.flat()).toEqual(['c3'])
})

test('two sessions racing to claim an unowned folder send a comment once', async () => {
  const $ = shared({ 'read:/repo': 3 })
  const sent = await Promise.all([
    tick($, { session: 'a', startedAt: 1 }, '/repo', lines(4)),
    tick($, { session: 'b', startedAt: 2 }, '/repo', lines(4)),
  ])
  expect(sent.flat()).toEqual(['c3'])
})

test('the newest session receives, until another claims the folder', async () => {
  const $ = shared()
  const old = { session: 'old', startedAt: 1 }
  const newer = { session: 'new', startedAt: 2 }
  expect(await owns($, old, '/repo')).toBe(true)
  expect(await owns($, newer, '/repo')).toBe(true)
  expect(await owns($, old, '/repo')).toBe(false)

  await claim($, old, '/repo', 3)
  expect(await owns($, newer, '/repo')).toBe(false)
  expect(await owns($, old, '/repo')).toBe(true)

  // A session started after the claim is the most recent claim.
  expect(await owns($, { session: 'newest', startedAt: 4 }, '/repo')).toBe(true)
  expect(await owns($, old, '/repo')).toBe(false)
})

test('a session moved into the project (a desktop spare folder) reads the project from then on', async () => {
  const $ = shared()
  const older = { session: 'older', startedAt: 1 }
  const desk = { session: 'desk', startedAt: 5 }
  // An older session has read the project's 3 comments; the desktop session starts in a spare folder with none.
  await tick($, older, '/repo', lines(3))
  await tick($, older, '/repo', lines(3))
  let folder = await moveTo($, desk, undefined, '/spares/spare-1')
  expect(await tick($, desk, folder!, '')).toEqual([])
  expect(await $.store.get('owner:/spares/spare-1')).toEqual({ session: 'desk', at: 5 })

  // The host moves it into the project: it gives the spare up, and as the newest session there it reads the
  // project from where its comments stand, so nothing old is resent.
  folder = await moveTo($, desk, folder, '/repo')
  expect(await $.store.get('owner:/spares/spare-1')).toBeUndefined()
  expect(await tick($, desk, folder!, lines(3))).toEqual([])
  expect(await tick($, desk, folder!, lines(4))).toEqual(['c3'])
  expect(await tick($, older, '/repo', lines(4))).toEqual([])
})

test('only the receiving session sends, and a folder it leaves goes to the newest', async () => {
  const $ = shared()
  const a = { session: 'a', startedAt: 1 }
  const b = { session: 'b', startedAt: 2 }
  await tick($, a, '/repo', lines(1))
  await tick($, b, '/repo', lines(1))
  await claim($, a, '/repo', 3)
  expect(await tick($, b, '/repo', lines(2))).toEqual([])
  expect(await tick($, a, '/repo', lines(2))).toEqual(['c1'])

  await release($, a, '/repo')
  expect(await tick($, b, '/repo', lines(3))).toEqual(['c2'])
})

test('the status is a dot and the short name, green here and red elsewhere; the details row has the version', () => {
  expect(statusFor(true)).toBe('🟢 Comment-mod')
  expect(statusFor(false)).toBe('🔴 Comment-mod')
  expect(versionFor('0.3.4')).toBe('Comment-mod v0.3.4')
  expect(colorFor(true)).toBe('success')
  expect(colorFor(false)).toBe('error')
  expect(detailFor(false)).toBe('Another session receives the dev overlay comments')
})

test("an app's overlay is old when its marker is missing or not the template's; no overlay is not old", () => {
  const marked = (v: string) => `// Claude Browser Comment Mod overlay ${v}: the plugin compares this line`
  expect(overlayOf(marked('0.4.1'))).toBe('0.4.1')
  expect(isOld(marked('0.4.1'), '0.4.1')).toBe(false)
  expect(isOld(marked('0.4.0'), '0.4.1')).toBe(true)
  expect(isOld('"use client"; // a copy from before 0.4.1', '0.4.1')).toBe(true)
  expect(isOld(null, '0.4.1')).toBe(false)
  expect(statusFor(true, true, '0.4.1')).toBe('🟡 Comment-mod v0.4.1 · overlay old')
  expect(colorFor(false, true)).toBe('warning')
})

test('Update overlay copies the two template files over the app, and the copy is then current', async () => {
  const files = new Map<string, string>([
    ['/plugin/templates/nextjs/app/dev-comments.tsx', '// Claude Browser Comment Mod overlay 0.4.1'],
    ['/plugin/templates/nextjs/app/api/dev/comments/route.ts', '// route'],
    ['/repo/app/dev-comments.tsx', '// old'],
  ])
  const fs = {
    read: async (path: string) => files.get(path) ?? Promise.reject(new Error('ENOENT')),
    write: async (path: string, text: string) => void files.set(path, text),
  }
  await updateOverlay({ fs } as unknown as EngineInterface, '/plugin', '/repo')
  expect(isOld(files.get('/repo/app/dev-comments.tsx') ?? null, '0.4.1')).toBe(false)
  expect(files.get('/repo/app/api/dev/comments/route.ts')).toBe('// route')
})
