import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { promptFor, take } from './comments'
import {
  addOverlayPrompt,
  appDirOf,
  claim,
  colorFor,
  deliver,
  detailFor,
  failingFor,
  inApp,
  isMissing,
  isOld,
  missingFor,
  type Me,
  moveTo,
  overlayOf,
  owns,
  poll,
  release,
  statusFor,
  unheardFor,
  takeNew,
  updateOverlay,
  versionFor,
} from './register'
import { adopts, entryName, FRESH_MS, resolvePath, SERVER_FRESH_MS, silence } from './listen'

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

test('a Next.js app with app/ and no overlay is missing one; anything else is not', () => {
  const next = JSON.stringify({ dependencies: { next: '^16.0.0' } })
  expect(isMissing(next, true, null)).toBe(true)
  expect(isMissing(JSON.stringify({ devDependencies: { next: '16' } }), true, null)).toBe(true)
  expect(isMissing(next, true, '// Claude Browser Comment Mod overlay 0.5.0')).toBe(false) // has one
  expect(isMissing(next, false, null)).toBe(false) // pages/ only: no App Router
  expect(isMissing(JSON.stringify({ dependencies: { vite: '7' } }), true, null)).toBe(false) // not Next.js
  expect(isMissing(null, true, null)).toBe(false) // no package.json
  expect(isMissing('{ not json', true, null)).toBe(false)
})

test('a missing overlay is yellow, under an unheard server and above an old overlay', () => {
  expect(statusFor(true, false, '0.5.1', 0, true)).toBe('🟡 Comment-mod · no overlay')
  expect(colorFor(true, false, 0, true)).toBe('warning')
  expect(statusFor(true, true, '0.5.1', 0, true)).toBe('🟡 Comment-mod · no overlay')
  expect(statusFor(true, false, '0.5.1', 1, true)).toBe('🔴 Comment-mod · 1 dev server unheard')
  expect(colorFor(true, false, 1, true)).toBe('error')
  expect(statusFor(true, false, '0.5.1')).toBe('🟢 Comment-mod')
  expect(missingFor('/Users/me/HROS')).toBe('HROS is a Next.js app with no comment overlay, so its pages have no Comment button.')
  const prompt = addOverlayPrompt('/plugin', '/Users/me/HROS')
  expect(prompt).toContain('/plugin/templates/nextjs/app/dev-comments.tsx to /Users/me/HROS/app/dev-comments.tsx')
  expect(prompt).toContain('every root layout')
  const src = addOverlayPrompt('/plugin', '/Users/me/site', 'src/app')
  expect(src).toContain('to /Users/me/site/src/app/dev-comments.tsx and')
  expect(src).toContain('to /Users/me/site/src/app/api/dev/comments/route.ts')
  expect(src).toContain('each src/app/**/layout.tsx')
})

test('the App Router folder is app/, else src/app/; app/ wins when both exist', async () => {
  const at = (...dirs: string[]) =>
    ({ fs: { stat: async (p: string) => (dirs.some(d => p === `/repo/${d}`) ? { kind: 'dir' } : Promise.reject(new Error('ENOENT'))) } }) as unknown as EngineInterface
  expect(await appDirOf(at('app'), '/repo')).toBe('app')
  expect(await appDirOf(at('src/app'), '/repo')).toBe('src/app')
  expect(await appDirOf(at('app', 'src/app'), '/repo')).toBe('app')
  expect(await appDirOf(at(), '/repo')).toBe(null)
  expect(inApp('src/app', 'app/api/dev/comments/route.ts')).toBe('src/app/api/dev/comments/route.ts')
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
  await updateOverlay({ fs } as unknown as EngineInterface, '/plugin', '/site', 'src/app')
  expect(files.get('/site/src/app/dev-comments.tsx')).toBe('// Claude Browser Comment Mod overlay 0.4.1')
  expect(files.get('/site/src/app/api/dev/comments/route.ts')).toBe('// route')
})

// A file system over a map, for the checks below: folders are the prefixes of the files' paths.
const disk = (entries: Record<string, string>) => {
  const files = new Map(Object.entries(entries))
  const isDir = (p: string) => [...files.keys()].some(k => k.startsWith(`${p}/`))
  const fs = {
    read: async (p: string) => (files.has(p) ? files.get(p)! : Promise.reject(new Error(`ENOENT ${p}`))),
    write: async (p: string, text: string) => void files.set(p, text),
    stat: async (p: string) => {
      if (files.has(p)) return { kind: 'file', size: 0, mtimeMs: 0, isLink: false, realPath: p }
      if (isDir(p)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, realPath: p }
      throw new Error(`ENOENT ${p}`)
    },
    list: async (p: string) => {
      if (!isDir(p)) throw new Error(`ENOENT ${p}`)
      const names = new Set([...files.keys()].filter(k => k.startsWith(`${p}/`)).map(k => k.slice(p.length + 1).split('/')[0]))
      return [...names].map(name => ({ name, kind: files.has(`${p}/${name}`) ? 'file' : 'dir', size: 0, mtimeMs: 0, isLink: false }))
    },
  }
  return { files, fs }
}
const withDisk = (entries: Record<string, string>) => {
  const { files, fs } = disk(entries)
  return { files, $: { ...shared(), fs } as unknown as EngineInterface }
}

// 2026-12-02: the session read /repo; a PR review served the app from a worktree in a scratchpad, whose route wrote the
// worktree's own .scratch/ (an overlay from before 0.5.0), and the comments never came.
const REPO = {
  '/repo/.git/HEAD': 'ref: refs/heads/main',
  '/repo/.git/worktrees/pr-219/gitdir': '/scratch/pr-219/.git',
  '/repo/.git/worktrees/pr-219/commondir': '../..',
  '/scratch/pr-219/.git': 'gitdir: /repo/.git/worktrees/pr-219',
  '/scratch/pr-219/package.json': '{}',
}
const REG = '/home/.claude/comment-mod'

test("a dev server in the repo's worktree reaches the session reading the main checkout", async () => {
  const { files, $ } = withDisk(REPO)
  const me = { session: 'main', startedAt: 1 }
  let p = await poll($, me, '/repo', REG, 10)
  expect(p.isOwner).toBe(true)
  expect(p.adopted).toEqual(['/scratch/pr-219'])
  expect(p.batches).toEqual([])

  // The first comment ever there creates the file, and is sent.
  files.set('/scratch/pr-219/.scratch/preview-comments.jsonl', line('Lost on 2026-12-02'))
  p = await poll($, me, '/repo', REG, 12, p.adopted)
  expect(p.batches.map(b => [b.folder, b.comments.map(c => c.comment)])).toEqual([['/scratch/pr-219', ['Lost on 2026-12-02']]])
  expect(promptFor(p.batches[0]!.comments, '/scratch/pr-219', true)).toContain('overlay running in /scratch/pr-219]')

  // Both folders are listed for the route, fresh.
  const listed = JSON.parse(files.get(`${REG}/listening/${entryName('/scratch/pr-219')}`)!)
  expect(listed).toEqual({ folder: '/scratch/pr-219', session: 'main', at: 12 })
  expect(JSON.parse(files.get(`${REG}/listening/${entryName('/repo')}`)!).at).toBe(12)
})

test("the session's own first comment is sent, though the file did not exist before it", async () => {
  const { files, $ } = withDisk({ '/app/package.json': '{}' })
  const me = { session: 's', startedAt: 1 }
  await poll($, me, '/app', REG, 1)
  files.set('/app/.scratch/preview-comments.jsonl', line('first'))
  expect((await poll($, me, '/app', REG, 3)).batches[0]!.comments.map(c => c.comment)).toEqual(['first'])
})

test('a session started in the worktree takes its comments over, and the main session stops reading them', async () => {
  const { files, $ } = withDisk(REPO)
  const main = { session: 'main', startedAt: 1 }
  const wt = { session: 'wt', startedAt: 5 }
  let p = await poll($, main, '/repo', REG, 2)
  files.set('/scratch/pr-219/.scratch/preview-comments.jsonl', line('a'))
  const q = await poll($, wt, '/scratch/pr-219', REG, 6)
  expect(q.isOwner).toBe(true)
  // The worktree session reads from where the main session's reading stood: 'a' was never sent, so it goes now.
  expect(q.batches.map(b => b.comments.map(c => c.comment))).toEqual([['a']])
  p = await poll($, main, '/repo', REG, 8, p.adopted)
  expect(p.adopted).toEqual([])
  expect(p.batches).toEqual([])
})

test("an adopting session that stopped is taken over; a session's own claim is not", async () => {
  const { $ } = withDisk(REPO)
  await poll($, { session: 'gone', startedAt: 1 }, '/repo', REG, 2)
  // 'gone' crashed; a new session in /repo adopts the worktree once 'gone''s entry is stale.
  const next = { session: 'next', startedAt: 3 }
  expect((await poll($, next, '/repo', REG, 4)).adopted).toEqual([])
  expect((await poll($, next, '/repo', REG, 2 + FRESH_MS)).adopted).toEqual(['/scratch/pr-219'])

  await claim($, { session: 'wt', startedAt: 9 }, '/scratch/pr-219', 9)
  expect(await adopts($, next, REG, '/scratch/pr-219', 10 * FRESH_MS)).toBe(false)
})

test('a session that leaves a folder lists it as stopped, so the route refuses its comments', async () => {
  const { files, $ } = withDisk({ '/app/package.json': '{}' })
  const me = { session: 's', startedAt: 1 }
  await poll($, me, '/app', REG, 1)
  await silence($, REG, me, '/app')
  expect(JSON.parse(files.get(`${REG}/listening/${entryName('/app')}`)!).at).toBe(0)
})

test('a dev server nobody hears turns every status red, with a line for it', async () => {
  const server = (cwd: string, to: string | null, at: number) => JSON.stringify({ cwd, origin: 'http://localhost:3181', to, at })
  const { $ } = withDisk({
    '/app/package.json': '{}',
    [`${REG}/servers/${entryName('/copy')}`]: server('/copy', null, 100),
    [`${REG}/servers/${entryName('/app')}`]: server('/app', '/app', 100),
    [`${REG}/servers/${entryName('/closed')}`]: server('/closed', null, 100 - SERVER_FRESH_MS),
  })
  const p = await poll($, { session: 's', startedAt: 1 }, '/app', REG, 101)
  expect(p.unheard.map(s => s.cwd)).toEqual(['/copy'])
  expect(statusFor(p.isOwner, false, '0.5.0', p.unheard.length)).toBe('🔴 Comment-mod · 1 dev server unheard')
  expect(colorFor(true, false, 1)).toBe('error')
  expect(colorFor(true, true, 1)).toBe('error')
  expect(unheardFor(p.unheard[0]!)).toContain('no session reads comments for /copy')
})

test("git's relative paths resolve as path.resolve does", () => {
  expect(resolvePath('/repo/.git/worktrees/x', '../..')).toBe('/repo/.git')
  expect(resolvePath('/a', '/b/./c/')).toBe('/b/c')
})

test("a worktree whose comments file links to the main checkout's (the 2026-12-02 stopgap) sends each comment once", async () => {
  const { files, fs } = disk(REPO)
  const main = '/repo/.scratch/preview-comments.jsonl'
  const link = '/scratch/pr-219/.scratch/preview-comments.jsonl'
  const linked = {
    ...fs,
    read: async (p: string) => fs.read(p === link ? main : p),
    stat: async (p: string, o?: unknown) => (p === link ? { ...(await fs.stat(main)), isLink: true, realPath: main } : fs.stat(p)),
  }
  const $ = { ...shared(), fs: linked } as unknown as EngineInterface
  const me = { session: 'main', startedAt: 1 }
  files.set(main, line('old'))
  let p = await poll($, me, '/repo', REG, 1)
  files.set(main, line('old') + line('new'))
  p = await poll($, me, '/repo', REG, 3, p.adopted)
  expect(p.adopted).toEqual(['/scratch/pr-219'])
  expect(p.batches.map(b => [b.folder, b.comments.map(c => c.comment)])).toEqual([['/repo', ['new']]])
})

test('between beats only the folder newly read and the session\'s own are listed again', async () => {
  const { files, $ } = withDisk(REPO)
  const me = { session: 'main', startedAt: 1 }
  const p = await poll($, me, '/repo', REG, 1)
  await poll($, me, '/repo', REG, 3, p.adopted, { beat: false })
  expect(JSON.parse(files.get(`${REG}/listening/${entryName('/repo')}`)!).at).toBe(3)
  expect(JSON.parse(files.get(`${REG}/listening/${entryName('/scratch/pr-219')}`)!).at).toBe(1)
})

// 2026-12-13: the comment was taken from the file and submitted while Claude was mid-task. A plugin's prompt waits for
// the session to be idle unless sent with `wait: false`, so it sat in the queue behind a long turn, the dot green.
const submitting = (answer: (text: string) => Promise<{ text: string; drop?: string }>) => {
  const sent: { text: string; wait?: boolean }[] = []
  const prompt = {
    submit: async (args: { text: string; wait?: boolean }) => (sent.push(args), answer(args.text)),
  }
  return { sent, prompt }
}

test('comments enter the running turn (wait: false), not a queue that waits for the session to be idle', async () => {
  const { files, $: base } = withDisk({ '/app/package.json': '{}' })
  const { sent, prompt } = submitting(async text => ({ text }))
  const $ = { ...base, prompt } as unknown as EngineInterface
  const me = { session: 's', startedAt: 1 }
  await poll($, me, '/app', REG, 1)
  files.set('/app/.scratch/preview-comments.jsonl', line('mock role goes by the profile picture'))
  const [batch] = (await poll($, me, '/app', REG, 3)).batches
  expect(await deliver($, me, REG, batch!, false)).toBe(undefined)
  expect(sent.length).toBe(1)
  expect(sent[0]!.wait).toBe(false)
  expect(sent[0]!.text).toContain('mock role goes by the profile picture')
  // Delivered once: the next tick has nothing.
  expect((await poll($, me, '/app', REG, 5)).batches).toEqual([])
})

test('a comment that does not enter is held and sent again, and meanwhile the route is told to refuse', async () => {
  const { files, $: base } = withDisk({ '/app/package.json': '{}' })
  let isDown = true
  const { sent, prompt } = submitting(async text => (isDown ? Promise.reject(new Error('session busy')) : { text }))
  const $ = { ...base, prompt } as unknown as EngineInterface
  const me = { session: 's', startedAt: 1 }
  const entry = () => JSON.parse(files.get(`${REG}/listening/${entryName('/app')}`)!).at
  await poll($, me, '/app', REG, 1)
  files.set('/app/.scratch/preview-comments.jsonl', line('first'))

  const [batch] = (await poll($, me, '/app', REG, 3)).batches
  expect(await deliver($, me, REG, batch!, false)).toBe('session busy')
  // Listed as stopped: the route refuses a comment that would not arrive either, and the dot turns red.
  expect(entry()).toBe(0)
  const quiet = new Set(['/app'])
  files.set('/app/.scratch/preview-comments.jsonl', line('first') + line('second'))
  let p = await poll($, me, '/app', REG, 5, [], { quiet })
  expect(entry()).toBe(0)
  // The held comment comes first, with the file's new line.
  expect(p.batches[0]!.comments.map(c => c.comment)).toEqual(['first', 'second'])
  expect(await deliver($, me, REG, p.batches[0]!, false)).toBe('session busy')

  isDown = false
  p = await poll($, me, '/app', REG, 7, [], { quiet })
  expect(await deliver($, me, REG, p.batches[0]!, false)).toBe(undefined)
  expect(sent.at(-1)!.text).toContain('first')
  expect(sent.at(-1)!.text).toContain('second')
  // Entered: nothing held, and listed again on the next tick.
  p = await poll($, me, '/app', REG, 9)
  expect(p.batches).toEqual([])
  expect(entry()).toBe(9)
})

test("a prompt another plugin's hook drops counts as not delivered", async () => {
  const { $: base } = withDisk({ '/app/package.json': '{}' })
  const { prompt } = submitting(async text => ({ text, drop: 'no prompts from plugins' }))
  const $ = { ...base, prompt } as unknown as EngineInterface
  const me = { session: 's', startedAt: 1 }
  const batch = { folder: '/app', comments: take(line('x'), 0).fresh }
  expect(await deliver($, me, REG, batch, false)).toBe('refused: no prompts from plugins')
  expect(await $.store.get('held:/app')).toEqual(batch.comments)
})

test('while a delivery is entering, new lines wait in the file and are taken after it', async () => {
  const { files, $ } = withDisk({ '/app/package.json': '{}' })
  const me = { session: 's', startedAt: 1 }
  await poll($, me, '/app', REG, 1)
  files.set('/app/.scratch/preview-comments.jsonl', line('a'))
  expect((await poll($, me, '/app', REG, 3, [], { take: false })).batches).toEqual([])
  expect((await poll($, me, '/app', REG, 5)).batches[0]!.comments.map(c => c.comment)).toEqual(['a'])
})

test('comments that do not reach Claude turn the status red, above everything else', () => {
  expect(statusFor(true, true, '0.5.3', 2, true, true)).toBe('🔴 Comment-mod · not delivering')
  expect(colorFor(true, false, 0, false, true)).toBe('error')
  expect(failingFor('/Users/me/PlayerboxOS', 'session busy')).toContain('PlayerboxOS did not reach Claude (session busy)')
})
