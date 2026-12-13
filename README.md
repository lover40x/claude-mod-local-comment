# Claude Browser Comment Mod

Comment on a running app like on an Artifact: click any element in the dev server's page, write a comment, and it
reaches the Claude Code session working in that folder as a prompt, with the page's path, the element's selector and
its text. Reference images can go with it: **Attach**, paste into the comment box, or drop onto it (up to 6; PNG,
JPEG, GIF or WebP, 10 MB each).

Two halves:

- **The plugin** (this folder): every 2 seconds the session that receives a folder's comments reads
  `.scratch/preview-comments.jsonl` there and submits the lines it hasn't sent yet. It remembers how far it got per
  folder, so a restart doesn't send them again. It also lists the folders it reads in `~/.claude/comment-mod/`, so
  the app knows where to write.
- **The overlay** (in the app): a dev-only button that writes those lines. `templates/nextjs/` has it for a Next.js
  App Router app. From overlay 0.6.0 the button is a small round chip (an icon and the status dot; the shortcut and
  where comments go are in its tooltip), and you can drag it anywhere: it stays where you left it, per origin, kept
  inside the window, and a drag never toggles comment mode or picks an element. Before, a wide pill fixed to the
  bottom-right corner covered the UI being checked.
  On touch (a phone, or the browser's device emulation), where nothing hovers, the first tap outlines an element
  with "Tap again to comment" and a second tap on it opens the comment box; sliding a finger outlines what it ends on
  (from 0.6.1; before, a tap picked at once with no outline).

A comment either reaches a Claude session or is refused where you wrote it. It is never written somewhere no session
reads (see [Where comments go](#where-comments-go)).

## Install

In a terminal session (`claude`), once:

```
/plugin install claude-browser-comment-mod --marketplace lover40x/claude-mod-local-comment
```

Answer `y` to add the marketplace and pick the user scope: it then runs in every session. From a local copy, name its
folder instead: `--marketplace ~/path/to/claude-mod-local-comment`.

## Add the overlay to a Next.js app

1. Copy `templates/nextjs/app/dev-comments.tsx` to `app/dev-comments.tsx`, and
   `templates/nextjs/app/api/dev/comments/route.ts` to `app/api/dev/comments/route.ts`.
2. In `app/layout.tsx`, import it and mount it inside `<body>`, under `next dev` only:

   ```tsx
   import DevComments from "./dev-comments";
   // …
   {process.env.NODE_ENV === "development" && <DevComments />}
   ```
3. Keep `.scratch/` out of git (`.gitignore`).

The route answers 404 outside `next dev`. Another stack needs a route that does what
`templates/nextjs/app/api/dev/comments/route.ts` does: find the folder a session reads (below), and append one JSON
line per comment to `.scratch/preview-comments.jsonl` there:

```json
{"at":"2026-10-14T04:00:00Z","path":"/dashboard","selector":"main > section.card","text":"Revenue by month","comment":"make this tile smaller"}
```

A comment's images are files under `.scratch/preview-comments/`, named on its line as `"images": [".scratch/preview-comments/<name>.png"]`.
A plugin's prompt carries text only, so the prompt gives Claude each image's full path to open; paths anywhere else
are left out.

## Where comments go

The dev server's folder and the Claude session's folder don't have to be the same. On 2026-12-02 a PR review served
the app from a git worktree in a scratchpad while the session read the main checkout: the overlay from before 0.5.0
wrote the worktree's `.scratch/`, the status stayed green, and the comments never arrived. From 0.5.0:

- **The plugin lists what it reads.** The session receiving a folder's comments writes
  `~/.claude/comment-mod/listening/<folder>.json` (`{ folder, session, at }`) every few seconds. An entry older than
  15 seconds is a session that stopped.
- **The route writes only there.** It sends a comment to the closest listed folder that is the server's own folder
  or holds it (a server in `apps/web` reaches the session in the repo's root; the line then names the server's folder
  as `server`). When no listed folder does, it writes nothing and answers 503; the overlay shows
  `Not sent: No Claude session reads comments for <folder>…` and keeps the comment in the box.
- **The overlay shows it before you write.** The Comment button has a dot, checked every 5 seconds: green when a
  session reads this server's comments (hover for which folder), red when none does. The comment box says so too.
- **Other checkouts of the repository are read too.** The receiving session also reads the repository's main checkout
  and every git worktree that has no session of its own, so a dev server started in a worktree (a PR review, a
  `launch.json` with another `cwd`) still reaches Claude, with the prompt naming the worktree. A session started in
  that worktree, or `/comments here` there, takes its comments over. This works with an overlay from before 0.5.0 too.
- **Every session says when a server is unheard.** The route also writes `~/.claude/comment-mod/servers/<folder>.json`
  each time its overlay checks in; while a page whose comments reach no session is open, the status in every session
  reads `🔴 Comment-mod · 1 dev server unheard` (red, as when another session receives the comments), and its details row names the server and its folder.

A server in a folder outside every repository a session reads (a copy, not a worktree) is refused, never lost: start
the server from the session's folder, or open Claude Code in the server's folder.

## When a comment reaches Claude

A comment goes into Claude's running turn, after the tool calls under way, or starts a turn when the session is idle.
Before 0.5.3 the plugin's prompt waited for the session to be idle: on 2026-12-13 a comment sent while Claude was in
the middle of a long task sat in the queue for over ten minutes, the dot green the whole time, and an interrupt would
have dropped it.

A comment that does not get in (the session refuses the prompt, or a hook drops it) is kept and offered again every 2
seconds, together with any newer ones, never skipped. Until it gets in, the session stops listing that folder, so the
route refuses new comments and the dot turns red: green means a comment sent now gets to Claude. The status under the
prompt reads `🔴 Comment-mod · not delivering`, and its details row says why.

## Which session receives the comments

One session per folder receives its comments; the others leave the file alone. The line under the prompt says which:
`🟢 Comment-mod` when this session receives them, `🔴 Comment-mod` when another session does, and
`🔴 Comment-mod · N dev servers unheard` in every session while an open page's comments reach no session. Clicking it opens a row
above the prompt that says where the comments go and the mod's version, with a **Move to this session** button while another
session receives them (the same as `/comments here`) and **Hide**.

- By default the newest session started in the folder receives them.
- `/comments here` makes this session receive them, until a session is started there later or another runs it.
- `/comments` alone says who receives them, which other checkouts this session reads, and any unheard dev server.
- When the receiving session ends, the newest one left takes over within 2 seconds (after a crash, run `/comments here`).
- A session's folder is its project root, checked every 2 seconds: when it moves (the desktop app starts a session in
  a spare folder and then moves it into the project, or `/cd`, or a worktree), it gives up the old folder and reads the
  new one from where that folder's comments stand. Before 0.3.1 it kept the first folder, so a desktop app session
  read the spare folder and never got a comment.

After installing or updating the plugin, restart the sessions already open: a running session keeps the version it
started with, and one from before 0.3.0 still sends every folder's comments to whichever session reads first.

## Keeping the overlay current

Updating the plugin never changes the overlay copied into an app. From 0.4.1 the template's
`app/dev-comments.tsx` carries a marker line (now `Claude Browser Comment Mod overlay 0.6.1`), and the plugin compares
the app's copy with its own template's. When they differ (a copy from before 0.4.1 has no marker), the status reads
`🟡 Comment-mod v0.6.1 · overlay old`; click it, then **Update overlay**, which copies `templates/nextjs/`'s two files
over the app's `dev-comments.tsx` and `api/dev/comments/route.ts`, and nothing else. A local edit to those
two files is replaced, so keep app-specific changes out of them. The app's App Router folder is checked: `app/` at the
folder's root, else `src/app/` (from 0.5.2). Change the marker with every change to either template file.

From 0.5.1 a Next.js app with **no** overlay is flagged too: when the session's folder has `next` in `package.json`
and an `app/` (or, from 0.5.2, `src/app/`) folder with no `dev-comments.tsx` in it, the status reads `🟡 Comment-mod · no overlay` (an unheard dev
server still wins with red). Before, only an existing copy was checked, so on 2026-12-03 HROS showed green while its
pages had no Comment button at all. The details row has **Add overlay**, which asks Claude to copy the two files and
mount `<DevComments />` in every root layout (an app can have several), then check the button shows. An app that
should never have the overlay keeps the yellow chip. Before 0.5.2 only `app/` was checked, so on 2026-12-10
makeio-website, whose pages live in `src/app/`, showed green with no Comment button; `src/app/` is checked now, and
Add overlay and Update overlay write there.

An overlay from before 0.5.0 still works with this plugin (in the session's folder and its worktrees), but only the
0.5.0 route refuses a comment no session would read and shows the dot. A 0.5.0 route needs sessions on plugin 0.5.0
or later: an older session lists nothing, so the route refuses its comments. Restart open sessions after updating.

## Check it

```
claude plugin validate .
claude plugin test .
node scripts/check-route.ts
```

`scripts/check-route.ts` runs the route template under Node 22.18 or later, with no Next.js, against a temporary HOME:
a server outside the session's folder is refused and writes nothing; one whose folder a session reads delivers there.
`claude plugin validate .` also reports that names starting with `claude-` are now reserved for Anthropic's own
plugins. That predates 0.5.0 and needs a rename of its own.

## License

MIT, see [LICENSE](LICENSE).
