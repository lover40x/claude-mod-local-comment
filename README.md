# Claude Browser Comment Mod

Comment on a running app like on an Artifact: click any element in the dev server's page, write a comment, and it
reaches the Claude Code session working in that folder as a prompt, with the page's path, the element's selector and
its text. Reference images can go with it: **Attach**, paste into the comment box, or drop onto it (up to 6; PNG,
JPEG, GIF or WebP, 10 MB each).

Two halves:

- **The plugin** (this folder): every 2 seconds the session that receives a folder's comments reads
  `.scratch/preview-comments.jsonl` there and submits the lines it hasn't sent yet. It remembers how far it got per
  folder, so a restart doesn't send them again.
- **The overlay** (in the app): a dev-only button that writes those lines. `templates/nextjs/` has it for a Next.js
  App Router app.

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

The route answers 404 outside `next dev`. Another stack needs only something that appends one JSON line per comment
to `.scratch/preview-comments.jsonl`, relative to the folder the Claude session runs in:

```json
{"at":"2026-10-14T04:00:00Z","path":"/dashboard","selector":"main > section.card","text":"Revenue by month","comment":"make this tile smaller"}
```

A comment's images are files under `.scratch/preview-comments/`, named on its line as `"images": [".scratch/preview-comments/<name>.png"]`.
A plugin's prompt carries text only, so the prompt gives Claude each image's full path to open; paths anywhere else
are left out.

The dev server and the Claude session must share that folder: comments from a server started in another worktree
land in that worktree's `.scratch/`. A session in a git worktree reads the worktree's file only, never the main
checkout's: when the dev server runs in the main checkout, comment to a session there.

## Which session receives the comments

One session per folder receives its comments; the others leave the file alone. The line under the prompt says which:
`🟢 Comment-mod` when this session receives them, `🔴 Comment-mod` when another session does. Clicking it opens a row
above the prompt that says where the comments go and the mod's version, with a **Move to this session** button while another
session receives them (the same as `/comments here`) and **Hide**.

- By default the newest session started in the folder receives them.
- `/comments here` makes this session receive them, until a session is started there later or another runs it.
- `/comments` alone says who receives them.
- When the receiving session ends, the newest one left takes over within 2 seconds (after a crash, run `/comments here`).
- A session's folder is its project root, checked every 2 seconds: when it moves (the desktop app starts a session in
  a spare folder and then moves it into the project, or `/cd`, or a worktree), it gives up the old folder and reads the
  new one from where that folder's comments stand. Before 0.3.1 it kept the first folder, so a desktop app session
  read the spare folder and never got a comment.

After installing or updating the plugin, restart the sessions already open: a running session keeps the version it
started with, and one from before 0.3.0 still sends every folder's comments to whichever session reads first.

## Keeping the overlay current

Updating the plugin never changes the overlay copied into an app. From 0.4.1 the template's
`app/dev-comments.tsx` carries a marker line (`Claude Browser Comment Mod overlay 0.4.1`), and the plugin compares the
app's copy with its own template's. When they differ (a copy from before 0.4.1 has no marker), the status reads
`🟡 Comment-mod v0.4.1 · overlay old`; click it, then **Update overlay**, which copies `templates/nextjs/`'s two files
over the app's `app/dev-comments.tsx` and `app/api/dev/comments/route.ts`, and nothing else. A local edit to those
two files is replaced, so keep app-specific changes out of them. Only a Next.js app with `app/` at the folder's root is
checked. Change the marker with every change to either template file.

## Check it

```
claude plugin validate .
claude plugin test .
```

## License

MIT, see [LICENSE](LICENSE).
