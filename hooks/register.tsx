import type { EngineInterface, Register } from 'claude-code'

import { type Comment, promptFor, take } from './comments'
import { adopts, checkoutsOf, heartbeat, type Me, registryOf, type Server, silence, unheardServers } from './listen'

export type { Me } from './listen'

// Written by the app's dev-only overlay (templates/nextjs: app/dev-comments.tsx → /api/dev/comments). From 0.5.0 the
// route writes to the folder a session listens to (listen.ts), whatever folder the server was started in; before,
// relative to the server's own folder.
const FILE = '.scratch/preview-comments.jsonl'

type Claim = { session: string; at: number }

// One session receives a folder's comments: the one with the latest claim. Starting a session claims the folders it
// polls, so with no `/comments here` the newest session receives; a session started earlier takes them back by claiming.
// A claim at 0 is a session reading another checkout of its repository for nobody else (`adopts`): any session there
// outranks it.
export async function owns($: EngineInterface, me: Me, folder: string): Promise<boolean> {
  const owner = (await $.store.get(`owner:${folder}`)) as Claim | undefined
  if (owner && owner.at >= me.startedAt) return owner.session === me.session
  await $.store.set(`owner:${folder}`, { session: me.session, at: me.startedAt })
  return true
}

export async function claim($: EngineInterface, me: Me, folder: string, now: number): Promise<void> {
  await $.store.set(`owner:${folder}`, { session: me.session, at: now })
}

// A session that ends gives its folders up, so the newest session left takes them on its next tick.
export async function release($: EngineInterface, me: Me, folder: string): Promise<void> {
  const owner = (await $.store.get(`owner:${folder}`)) as Claim | undefined
  if (owner?.session === me.session) await $.store.delete(`owner:${folder}`)
}

// The comments in `file` that no session has sent yet, marked sent. The position is kept per folder by its real path:
// keyed by the session's cwd, a worktree session (whose cwd can name the main checkout) and a main-checkout session
// shared one, reset each other's count and resent everything. `read:` and not the old `offset:` keys, which hold
// those broken counts.
export async function takeNew($: EngineInterface, me: Me, folder: string, file: string): Promise<Comment[]> {
  const at = `read:${folder}`
  const stored = await $.store.get(at)
  // First time in this folder: start at the end, so comments from before the plugin was installed aren't resent.
  if (stored == null) {
    await $.store.set(at, take(file, 0).offset)
    return []
  }
  const before = Number(stored)
  const { fresh, offset } = take(file, before)
  if (offset === before) return []
  // ponytail: the store has no compare-and-set, so the owner and position are read again just before the write; two
  // ticks can still both send if they land between these two calls. A lock file via $.fs if that's ever seen.
  const [owner, now] = await Promise.all([$.store.get(`owner:${folder}`), $.store.get(at)])
  if ((owner as Claim | undefined)?.session !== me.session || Number(now) !== before) return []
  await $.store.set(at, offset)
  return fresh
}

// The real path of the session's project folder, so a worktree and its main checkout never share a key whatever cwd
// the session reports. Read on every tick, never kept: a desktop app session starts in a spare folder and is then moved
// into the project (which deletes the spare), and `/cd` or a worktree move change it too.
async function folderOf($: EngineInterface): Promise<string | undefined> {
  const root = await $.session.root().catch(() => '.')
  return (await $.fs.stat(root, { resolve: true }).catch(() => null))?.realPath
}

// The session's folder is now `to`: it gives up the folder it left, so the newest session there takes it, and reads
// `to` by the usual rules (owns, takeNew), from that folder's own position.
export async function moveTo($: EngineInterface, me: Me, from: string | undefined, to: string | undefined): Promise<string | undefined> {
  if (from && from !== to) await release($, me, from)
  return to
}

// Gives up the folders this session read and tells the route it stopped, so the route refuses their comments (or a
// session there takes them) instead of writing them for nobody.
async function leave($: EngineInterface, me: Me, reg: string | undefined, folders: readonly string[]): Promise<void> {
  for (const f of folders) {
    await release($, me, f)
    if (reg) await silence($, reg, me, f).catch(() => undefined)
  }
}

export type Batch = { folder: string; comments: Comment[] }
// One tick: whether this session receives its folder's comments, the other checkouts it reads for nobody else, the dev
// servers whose comments reach no session, and the new comments, per folder.
export type Poll = { isOwner: boolean; adopted: string[]; unheard: Server[]; batches: Batch[] }

// Comments taken from a folder's file that did not enter the session, offered again before the file's new lines.
const heldKey = (folder: string) => `held:${folder}`

// Hands a folder's comments to Claude: into the running turn, after the tool calls under way (`wait: false`), or as a
// turn of their own when the session is idle. Without `wait: false` a plugin's prompt waits for the session to be idle:
// on 2026-12-13 a comment sent while Claude was mid-task sat in the queue behind a turn that went on for over ten
// minutes, the dot green all along, and an interrupt would have dropped it. Returns undefined once the comments
// entered, else why not: then they are held for the next tick, and the folder is listed as stopped until they enter,
// so the route refuses new comments and the dot turns red, rather than taking comments that would not arrive either.
export async function deliver(
  $: EngineInterface,
  me: Me,
  reg: string | undefined,
  { folder, comments }: Batch,
  isElsewhere: boolean,
): Promise<string | undefined> {
  const why = await $.prompt.submit({ text: promptFor(comments, folder, isElsewhere), wait: false }).then(
    r => (r.drop === undefined ? undefined : `refused: ${r.drop}`),
    (e: unknown) => (e instanceof Error ? e.message : String(e)) || 'failed',
  )
  if (why === undefined) {
    await $.store.delete(heldKey(folder))
    return undefined
  }
  await $.store.set(heldKey(folder), comments)
  if (reg) await silence($, reg, me, folder).catch(() => undefined)
  return why
}

// `reg` is the meeting folder (listen.ts), undefined when HOME is unknown; `wasAdopted`, the last tick's `adopted`;
// `beat`, whether to refresh this session's entries there this tick (every few ticks: a repository can have dozens of
// worktrees, and an entry stays fresh for FRESH_MS); `cache`, checkoutsOf's; `take`, whether to take new comments
// (not while a delivery is still entering: they wait in the file and go with the next one); `quiet`, folders whose
// comments are not entering (deliver), left listed as stopped.
export async function poll(
  $: EngineInterface,
  me: Me,
  dir: string,
  reg: string | undefined,
  now: number,
  wasAdopted: readonly string[] = [],
  {
    beat = true,
    cache,
    take = true,
    quiet = new Set<string>(),
  }: { beat?: boolean; cache?: Map<string, string>; take?: boolean; quiet?: ReadonlySet<string> } = {},
): Promise<Poll> {
  const isOwner = await owns($, me, dir)
  const adopted: string[] = []
  const batches: Batch[] = []
  if (isOwner) {
    for (const folder of await checkoutsOf($, dir, cache)) if (await adopts($, me, reg, folder, now)) adopted.push(folder)
    await leave($, me, reg, wasAdopted.filter(f => !adopted.includes(f)))
    // Its own folder first: a checkout whose comments file is a link to one already read (a stopgap, as on
    // 2026-12-02) is not read twice, or every comment would be sent twice.
    const files = new Set<string>()
    for (const folder of [dir, ...adopted]) {
      if (reg && !quiet.has(folder) && (beat || !wasAdopted.includes(folder) || folder === dir)) {
        // A folder newly read is listed at once; the session's own folder too, cheap and the one that matters most.
        await heartbeat($, reg, me, folder, now).catch(() => undefined)
      }
      if (!take) continue
      const real = (await $.fs.stat(`${folder}/${FILE}`, { resolve: true }).catch(() => null))?.realPath ?? `${folder}/${FILE}`
      if (files.has(real)) continue
      files.add(real)
      // No file yet reads as empty, so the folder's position starts at 0 and the comment that creates the file is
      // sent. Before 0.5.0 a missing file left no position, and the first comment ever was taken as old and skipped.
      const file = await $.fs.read(`${folder}/${FILE}`).catch(() => '')
      const held = ((await $.store.get(heldKey(folder))) as Comment[] | undefined) ?? []
      const comments = [...held, ...(await takeNew($, me, folder, String(file)))]
      if (comments.length) batches.push({ folder, comments })
    }
  } else {
    // Another session receives this folder now; it reads the other checkouts from here on.
    await leave($, me, reg, wasAdopted)
  }
  const unheard = reg ? await unheardServers($, reg, now) : []
  return { isOwner, adopted, unheard, batches }
}

// The overlay in the app, copied from templates/nextjs. Plugin updates never touch the app's copy, so the plugin
// compares the copy's marker line with its own template's.
// The template's paths, under its app/; in the app they go under its App Router folder, app/ or src/app/ (appDirOf).
export const OVERLAY_FILES = ['app/dev-comments.tsx', 'app/api/dev/comments/route.ts'] as const
// Where Next.js reads the App Router: app/ at the folder's root, else src/app/ (app/ wins when both exist). Before
// 0.5.2 only app/ was checked, so on 2026-12-10 makeio-website (src/app) showed green with no Comment button at all.
export const APP_DIRS = ['app', 'src/app'] as const
export type AppDir = (typeof APP_DIRS)[number]
export const inApp = (appDir: AppDir, file: string) => file.replace(/^app\//, `${appDir}/`)
export async function appDirOf($: EngineInterface, dir: string): Promise<AppDir | null> {
  for (const appDir of APP_DIRS) if ((await $.fs.stat(`${dir}/${appDir}`).catch(() => null))?.kind === 'dir') return appDir
  return null
}
export const overlayOf = (text: string) => /Comment Mod overlay (\d+\.\d+\.\d+)/.exec(text)?.[1]
// Old: the folder has an overlay and its marker (none before 0.4.1) is not the template's. No overlay is not old.
export const isOld = (app: string | null, template: string | undefined) =>
  typeof app === 'string' && overlayOf(app) !== template
// Missing: a Next.js App Router app (`next` in package.json, an app/ or src/app/ folder) with no overlay, so its
// pages have no Comment button. On 2026-12-03 HROS had none while the status stayed green, because only an existing
// copy was ever checked.
export const isMissing = (pkg: string | null, hasAppDir: boolean, app: string | null) => {
  if (app !== null || !hasAppDir || pkg === null) return false
  try {
    const p = JSON.parse(pkg) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
    return !!(p.dependencies?.next ?? p.devDependencies?.next)
  } catch {
    return false
  }
}
// What Add overlay asks Claude to do: the two files are a copy, but mounting it means editing the app's root layouts,
// which only Claude can do well (an app can have several, as HROS has three).
export const addOverlayPrompt = (root: string, dir: string, appDir: AppDir = 'app') =>
  `Add the Claude Browser Comment Mod overlay to the app in ${dir}, so its pages get the Comment button: copy ` +
  `${root}/templates/nextjs/app/dev-comments.tsx to ${dir}/${appDir}/dev-comments.tsx and ` +
  `${root}/templates/nextjs/app/api/dev/comments/route.ts to ${dir}/${appDir}/api/dev/comments/route.ts, then in every root ` +
  `layout (each ${appDir}/**/layout.tsx with its own <body>) import DevComments from it (a relative path) ` +
  `and mount {process.env.NODE_ENV === "development" && <DevComments />} inside <body>. Keep .scratch/ git-ignored. ` +
  `Then check the Comment button shows on a page of the running dev server. See ${root}/README.md, "Add the overlay to a Next.js app".`

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// The status under the prompt: red (the theme's `error`), as for any comments that don't come here, while a dev
// server's comments reach no session, whichever session this is; else yellow (`warning`) while the folder's Next.js
// app has no overlay, or, with the version, while its overlay is old; else green (`success`) while this session
// receives the folder's comments and red while another one does.
// The dot is an emoji: the desktop draws a chip nested in another plugin's hint as a grey pill, dropping Text colours,
// and an emoji keeps its own.
// No version on a green or red chip, to keep the line short: the details row carries it.
// Above all of them, red while comments this session took do not enter it (deliver): the route refuses new ones then.
export const statusFor = (
  isOwner: boolean,
  isOverlayOld = false,
  version = '?',
  unheard = 0,
  isOverlayMissing = false,
  isFailing = false,
) =>
  isFailing
    ? '🔴 Comment-mod · not delivering'
    : unheard
    ? `🔴 Comment-mod · ${plural(unheard, 'dev server')} unheard`
    : isOverlayMissing
      ? '🟡 Comment-mod · no overlay'
      : isOverlayOld
        ? `🟡 Comment-mod v${version} · overlay old`
        : `${isOwner ? '🟢' : '🔴'} Comment-mod`
export const colorFor = (isOwner: boolean, isOverlayOld = false, unheard = 0, isOverlayMissing = false, isFailing = false) =>
  isFailing || unheard ? 'error' : isOverlayMissing || isOverlayOld ? 'warning' : isOwner ? 'success' : 'error'
// One line per folder whose comments are not entering the session, with why.
export const failingFor = (folder: string, why: string) =>
  `Comments from ${nameOf(folder)} did not reach Claude (${why}). Trying again every 2 seconds; until then the page refuses new ones.`
export const missingFor = (dir: string) =>
  `${nameOf(dir)} is a Next.js app with no comment overlay, so its pages have no Comment button.`
const nameOf = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? path
// The details row above the prompt, opened by a click on the status: where the comments go now, and the version.
export const detailFor = (isOwner: boolean, adopted: readonly string[] = []) =>
  isOwner
    ? `This session receives the dev overlay comments${
        adopted.length ? ` (and ${plural(adopted.length, 'other checkout')}: ${adopted.map(nameOf).join(', ')})` : ''
      }`
    : 'Another session receives the dev overlay comments'
// One line per server whose comments reach nobody.
export const unheardFor = (s: Server) =>
  `${s.origin}: no session reads comments for ${s.cwd}, so the page refuses them. Open Claude Code there, or start the server from a session's folder.`
export const versionFor = (version: string) => `Comment-mod v${version}`

// What is drawn: whether this session receives the folder's comments, unknown (nothing drawn) until the first tick;
// the other checkouts it reads; the dev servers nobody hears; whether the app's overlay is old; and whether the
// details row above the prompt is open.
type View = {
  isOwner?: boolean
  adopted: string[]
  unheard: Server[]
  // Folder → why its comments did not enter the session (deliver), while they are held.
  failing: Record<string, string>
  isOverlayOld?: boolean
  isOverlayMissing?: boolean
  appDir?: AppDir
  isOpen?: boolean
}

function show($: EngineInterface, view: View, next: Omit<View, 'isOpen'>): void {
  const was = JSON.stringify([view.isOwner, view.adopted, view.unheard.map(s => s.cwd), view.isOverlayOld, view.isOverlayMissing, view.failing])
  const now = JSON.stringify([next.isOwner, next.adopted, next.unheard.map(s => s.cwd), next.isOverlayOld, next.isOverlayMissing, next.failing])
  Object.assign(view, next)
  if (was !== now) $.ui.invalidate('ui.render')
}

// The row's Update overlay: copies the plugin's templates over the app's overlay files, and nothing else.
export async function updateOverlay($: EngineInterface, root: string, dir: string, appDir: AppDir = 'app'): Promise<void> {
  for (const file of OVERLAY_FILES)
    await $.fs.write(`${dir}/${inApp(appDir, file)}`, await $.fs.read(`${root}/templates/nextjs/${file}`))
}

function setOpen($: EngineInterface, view: View, isOpen: boolean): void {
  view.isOpen = isOpen
  $.ui.invalidate('ui.render')
}

// `/comments here` and the row's button: this session takes the folder's comments.
async function takeHere($: EngineInterface, me: Me, view: View, dir: string): Promise<void> {
  await claim($, me, dir, await $.clock.now())
  show($, view, { ...view, isOwner: true })
}

export const register: Register = on => {
  let me: Me | undefined
  let folder: string | undefined
  let reg: string | undefined
  const view: View = { adopted: [], unheard: [], failing: {} }
  // Whether comments are being handed over now (deliver): the next ones wait in the file until they have entered.
  let isDelivering = false
  let version = '?'
  let overlay: string | undefined

  on('session.start', async ($, e, next) => {
    me = { session: await $.session.id(), startedAt: await $.clock.now() }
    const home = await $.env.get('HOME')
    reg = home ? registryOf(home) : undefined
    version = await $.fs
      .read(`${$.plugin.root}/.claude-plugin/plugin.json`)
      .then(text => String(JSON.parse(text).version ?? '?'))
      .catch(() => '?')
    overlay = await $.fs
      .read(`${$.plugin.root}/templates/nextjs/${OVERLAY_FILES[0]}`)
      .then(overlayOf)
      .catch(() => undefined)
    // 0.3.1 and earlier pinned a status line; this version draws on the hint line instead.
    $.ui.status(undefined)
    await $.command.register({
      name: 'comments',
      description: 'Shows which session receives the dev server overlay comments; `here` makes it this one',
      argumentHint: '[here]',
      immediate: true,
    })

    // ponytail: polls every 2s; a file watch if the API grows one
    let ticks = 0
    const cache = new Map<string, string>()
    $.clock.every(2000, async () => {
      if (!me) return
      const left = folder
      const dir = (folder = await moveTo($, me, folder, await folderOf($)))
      if (left && left !== dir && reg) await silence($, reg, me, left).catch(() => undefined)
      if (!dir) return
      // The other checkouts' entries every third tick (6s), well inside FRESH_MS.
      const result = await poll($, me, dir, reg, await $.clock.now(), view.adopted, {
        beat: ticks++ % 3 === 0,
        cache,
        take: !isDelivering,
        quiet: new Set(Object.keys(view.failing)),
      })
      const appDir = await appDirOf($, dir)
      const app = appDir ? await $.fs.read(`${dir}/${inApp(appDir, OVERLAY_FILES[0])}`).catch(() => null) : null
      const pkg = appDir && app === null ? await $.fs.read(`${dir}/package.json`).catch(() => null) : null
      const hasAppDir = appDir !== null
      // A folder this session no longer reads is no longer its to report.
      const reading = new Set([dir, ...result.adopted])
      const failing = Object.fromEntries(Object.entries(view.failing).filter(([f]) => result.isOwner && reading.has(f)))
      show($, view, {
        ...result,
        failing,
        appDir: appDir ?? undefined,
        isOverlayOld: isOld(app, overlay),
        isOverlayMissing: isMissing(pkg === null ? null : String(pkg), hasAppDir, app),
      })
      if (!result.batches.length) return

      // Not awaited by the tick: a prompt entering a running turn resolves only after the tool calls under way, and
      // the ticks go on listing this session for the route meanwhile.
      isDelivering = true
      const session = me
      void (async () => {
        for (const batch of result.batches) {
          const { folder: from, comments } = batch
          const why = await deliver($, session, reg, batch, from !== dir)
          const n = plural(comments.length, 'preview comment')
          const was = view.failing[from]
          const { [from]: _, ...rest } = view.failing
          show($, view, { ...view, failing: why === undefined ? rest : { ...rest, [from]: why } })
          if (why === undefined) $.ui.toast(`${n} sent to Claude${from === dir ? '' : ` from ${nameOf(from)}`}`)
          else if (was === undefined) $.ui.toast(`${n} did not reach Claude (${why}): trying again`)
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          isDelivering = false
        })
    })

    return next(e)
  })

  on('command.run', { command: 'comments' }, async ($, e) => {
    if (!me) return { text: 'Comments: this session has no folder to read.' }
    const dir = (folder = await moveTo($, me, folder, await folderOf($)))
    if (!dir) return { text: 'Comments: this session has no folder to read.' }
    if (e.args.trim() === 'here') await takeHere($, me, view, dir)
    const isOwner = await owns($, me, dir)
    const also = isOwner && view.adopted.length ? ` Also from ${view.adopted.map(f => `${f}/${FILE}`).join(', ')}.` : ''
    const unheard =
      Object.entries(view.failing).map(([f, why]) => `\n${failingFor(f, why)}`).join('') +
      view.unheard.map(s => `\n${unheardFor(s)}`).join('')
    const missing = view.isOverlayMissing ? `\n${missingFor(dir)} Open the status's details and press Add overlay.` : ''
    return {
      text:
        (isOwner
          ? `Comments from ${dir}/${FILE} come to this session.${also}`
          : `Another session receives the comments from ${dir}/${FILE}. Run /comments here to take them.`) +
        missing +
        unheard,
    }
  })

  // A chip on the hint line under the chat box, beside the app's own hints: green while this session receives the
  // comments, red while another one does or while a dev server's comments reach nobody. The desktop draws that
  // line whole, hidden Boxes included, so nothing there waits for a hover: a click opens the details row above the
  // prompt, where buttons draw as meant.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    const engine = await next(e)
    const isOwner = view.isOwner
    if (isOwner === undefined) return engine
    const { Box, Button, Text } = $.ui.resolve(e)
    const unheard = view.unheard.length
    const isFailing = Object.keys(view.failing).length > 0
    return (
      <Box flexDirection="row" gap={2}>
        {engine}
        {/* No `label`: given one, the desktop draws it plain, in place of the coloured Text. */}
        <Button key="comment-mod" plain onPress={() => setOpen($, view, !view.isOpen)}>
          <Text color={colorFor(isOwner, view.isOverlayOld, unheard, view.isOverlayMissing, isFailing)}>
            {statusFor(isOwner, view.isOverlayOld, version, unheard, view.isOverlayMissing, isFailing)}
          </Text>
        </Button>
      </Box>
    )
  })

  // The details, above the prompt while opened: where the comments go, the version, Move to this session while another
  // session receives them, and Hide; under them, a line for each dev server whose comments reach nobody.
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
    const isOwner = view.isOwner
    if (e.props.hasSurvey || !view.isOpen || isOwner === undefined) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" gap={1}>
          <Text color={colorFor(isOwner)}>●</Text>
          <Text>{detailFor(isOwner, view.adopted)}</Text>
          <Text dimColor>· {versionFor(version)}</Text>
          {view.isOverlayOld && folder ? (
            <Button
              key="update-overlay"
              label="Update overlay"
              onPress={async () => {
                const dir = folder
                if (!dir) return
                const appDir = view.appDir ?? 'app'
                await updateOverlay($, $.plugin.root, dir, appDir)
                show($, view, { ...view, isOverlayOld: false })
                $.ui.toast(`Overlay updated to ${overlay ?? version}: ${OVERLAY_FILES.map(f => inApp(appDir, f)).join(', ')}`)
              }}
            />
          ) : null}
          {isOwner ? null : (
            <Button key="move" label="Move to this session" plain onPress={() => (me && folder ? takeHere($, me, view, folder) : undefined)} />
          )}
          <Button key="hide" label="Hide" plain dimColor onPress={() => setOpen($, view, false)} />
        </Box>
        {view.isOverlayMissing && folder ? (
          <Box key="missing" flexDirection="row" gap={1}>
            <Text color="warning">●</Text>
            <Text>{missingFor(folder)}</Text>
            <Button
              key="add-overlay"
              label="Add overlay"
              onPress={async () => {
                const dir = folder
                if (!dir) return
                setOpen($, view, false)
                await $.prompt.submit({ text: addOverlayPrompt($.plugin.root, dir, view.appDir) })
              }}
            />
          </Box>
        ) : null}
        {Object.entries(view.failing).map(([f, why]) => (
          <Box key={`failing-${f}`} flexDirection="row" gap={1}>
            <Text color="error">●</Text>
            <Text>{failingFor(f, why)}</Text>
          </Box>
        ))}
        {view.unheard.map(s => (
          <Box key={`unheard-${s.cwd}`} flexDirection="row" gap={1}>
            <Text color="error">●</Text>
            <Text>{unheardFor(s)}</Text>
          </Box>
        ))}
      </Box>
    )
  })

  // `clear` keeps the process (and the person at it) going under a new id, so it keeps its folders.
  on('session.end', async ($, e, next) => {
    if (e.reason !== 'clear' && me && folder) await leave($, me, reg, [folder, ...view.adopted])
    return next(e)
  })
}
