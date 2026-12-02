import type { EngineInterface } from 'claude-code'

// Where the plugin and the overlay's route meet, outside every project, so a dev server finds the session that
// reads its comments whatever folder it was started in (a launch config's `cwd`, a worktree in a scratchpad):
//   listening/<folder>.json  { folder, session, at }: a session reads <folder>/.scratch/preview-comments.jsonl, `at`
//                            refreshed every tick. The route writes only to a folder listed here with a fresh `at`, and
//                            refuses a comment, visibly, when none holds its own folder.
//   servers/<cwd>.json       { cwd, origin, to, at }: a dev server's route, written each time its overlay checks in;
//                            `to` the folder its comments go to, null when no session reads them.
// The plugin's file system has no delete: a session that stops reading sets its `at` to 0.
export const registryOf = (home: string) => `${home}/.claude/comment-mod`
export const entryName = (path: string) => `${encodeURIComponent(path)}.json`

// A listening entry older than this is a session that stopped (ended, crashed, or a version before 0.5.0); the route
// checks against the same number. A server entry older than SERVER_FRESH_MS is a page no longer open.
export const FRESH_MS = 15_000
export const SERVER_FRESH_MS = 30_000

export type Me = { session: string; startedAt: number }
export type Listening = { folder: string; session: string; at: number }
export type Server = { cwd: string; origin: string; to: string | null; at: number }
type Claim = { session: string; at: number }

async function readJson<T>($: EngineInterface, path: string): Promise<T | undefined> {
  return $.fs.read(path).then(text => JSON.parse(String(text)) as T).catch(() => undefined)
}

export async function heartbeat($: EngineInterface, reg: string, me: Me, folder: string, at: number): Promise<void> {
  const entry: Listening = { folder, session: me.session, at }
  await $.fs.write(`${reg}/listening/${entryName(folder)}`, JSON.stringify(entry))
}

// This session no longer reads `folder`: its entry goes stale at once, unless another session has written it since.
export async function silence($: EngineInterface, reg: string, me: Me, folder: string): Promise<void> {
  const entry = await readJson<Listening>($, `${reg}/listening/${entryName(folder)}`)
  if (entry?.session === me.session) await heartbeat($, reg, me, folder, 0)
}

// `rel` against the folder `base`, as path.resolve does, for the paths git writes (absolute, or `../..`).
export function resolvePath(base: string, rel: string): string {
  const out: string[] = []
  for (const part of (rel.startsWith('/') ? rel : `${base}/${rel}`).split('/')) {
    if (!part || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `/${out.join('/')}`
}
const parentOf = (path: string) => path.replace(/\/[^/]+\/?$/, '') || '/'

// The repository's shared git folder for a checkout: its `.git` folder, or, for a linked worktree, the folder its
// `.git` file names, by way of that folder's `commondir`. Undefined outside git.
async function commonDirOf($: EngineInterface, folder: string): Promise<string | undefined> {
  const dotGit = `${folder}/.git`
  const stat = await $.fs.stat(dotGit).catch(() => null)
  if (!stat) return undefined
  if (stat.kind === 'dir') return dotGit
  const gitdir = /^gitdir:\s*(.+)$/m.exec(String(await $.fs.read(dotGit).catch(() => '')))?.[1]?.trim()
  if (!gitdir) return undefined
  const own = resolvePath(folder, gitdir)
  const common = String(await $.fs.read(`${own}/commondir`).catch(() => '')).trim()
  return common ? resolvePath(own, common) : own
}

// The folder's repository's other checkouts, by real path: the main checkout and every linked worktree that is still
// on disk. A dev server can run in any of them, as a PR review's worktree in a scratchpad did on 2026-12-02 while
// the session read the main checkout. Empty outside git.
// `cache` keeps each worktree's real path by its entry under .git/worktrees/ from tick to tick, so a repository with
// many worktrees costs one listing a tick, plus a read for each new one.
export async function checkoutsOf($: EngineInterface, folder: string, cache = new Map<string, string>()): Promise<string[]> {
  const common = await commonDirOf($, folder)
  if (!common) return []
  // The main checkout holds the shared .git folder (none for a bare repository); each linked worktree has an entry
  // under .git/worktrees/ whose `gitdir` names the worktree's own `.git` file.
  const entries = common.endsWith('/.git') ? [common] : []
  for (const tree of await $.fs.list(`${common}/worktrees`).catch(() => [])) entries.push(`${common}/worktrees/${tree.name}`)
  const real = await Promise.all(
    entries.map(async entry => {
      if (cache.has(entry)) return cache.get(entry)
      const gitdir = entry === common ? common : String(await $.fs.read(`${entry}/gitdir`).catch(() => '')).trim()
      const path = gitdir ? parentOf(resolvePath(entry, gitdir)) : undefined
      const stat = path ? await $.fs.stat(path, { resolve: true }).catch(() => null) : null
      const found = stat?.kind === 'dir' && stat.realPath ? stat.realPath : null
      // A worktree whose folder is not there yet is looked for again next tick.
      if (found) cache.set(entry, found)
      return found
    }),
  )
  return [...new Set(real.filter((f): f is string => !!f && f !== folder))]
}

// The session receiving a folder's comments also reads its repository's other checkouts that no session reads, so a
// dev server started in one of them still reaches Claude. Its claim on such a checkout is at 0, so any session that
// starts or runs `/comments here` there outranks it (`owns`). An adopting session that stopped (its entry went stale)
// is taken over; a session's own claim is left alone, as `owns` leaves it.
export async function adopts($: EngineInterface, me: Me, reg: string | undefined, folder: string, now: number): Promise<boolean> {
  const owner = (await $.store.get(`owner:${folder}`)) as Claim | undefined
  if (owner?.session === me.session) return true
  if (owner) {
    if (owner.at !== 0 || !reg) return false
    const entry = await readJson<Listening>($, `${reg}/listening/${entryName(folder)}`)
    if (entry?.session === owner.session && now - entry.at < FRESH_MS) return false
  }
  await $.store.set(`owner:${folder}`, { session: me.session, at: 0 })
  return true
}

// The dev servers whose overlay checked in lately and whose comments reach no session: the route refuses them, and
// every session's status says so, so a green dot never stands beside a page whose comments go nowhere.
export async function unheardServers($: EngineInterface, reg: string, now: number): Promise<Server[]> {
  const entries = await $.fs.list(`${reg}/servers`).catch(() => [])
  const servers = await Promise.all(
    entries.filter(e => e.name.endsWith('.json')).map(e => readJson<Server>($, `${reg}/servers/${e.name}`)),
  )
  return servers.filter((s): s is Server => !!s && s.to == null && now - s.at < SERVER_FRESH_MS)
}
