import { appendFile, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { sep } from "node:path";

// Dev only: the comment overlay (app/dev-comments.tsx) posts here, and the Claude Browser Comment Mod plugin reads the file and
// hands each new line to Claude. Gone outside `next dev`. Claude Browser Comment Mod overlay 0.5.0 (see dev-comments.tsx).
// The overlay sends a form: the comment's fields, and an `image` file for each reference picture attached. Each is
// saved under .scratch/preview-comments/ and named on the line, where the plugin points Claude at it.
//
// Where: the plugin lists each folder a Claude session reads under ~/.claude/comment-mod/listening/, refreshed every
// 2 seconds. A comment goes to the closest of those folders that is this server's folder or holds it, whatever folder
// the server was started in. When none does, nothing is written and the overlay says so: a comment never lands in a
// file no session reads. GET answers where comments go now, for the overlay's status dot.

const REGISTRY = `${homedir()}/.claude/comment-mod`;
// As the plugin's FRESH_MS: a folder not refreshed for this long has no session reading it.
const FRESH_MS = 15_000;
const KINDS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const MAX_IMAGES = 6;
const MAX_BYTES = 10 * 1024 * 1024;

const bad = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });
const isDev = () => process.env.NODE_ENV === "development";

// The folder whose Claude session receives this server's comments, or null.
async function listenerFor(cwd: string): Promise<string | null> {
  const names = await readdir(`${REGISTRY}/listening`).catch(() => [] as string[]);
  const now = Date.now();
  const entries = await Promise.all(
    names.map((name) =>
      readFile(`${REGISTRY}/listening/${name}`, "utf8")
        .then((text) => JSON.parse(text) as { folder?: unknown; at?: unknown })
        .catch(() => null),
    ),
  );
  const folders = entries.flatMap((e) =>
    e && typeof e.folder === "string" && typeof e.at === "number" && now - e.at < FRESH_MS ? [e.folder] : [],
  );
  const holds = (folder: string) => cwd === folder || cwd.startsWith(folder.endsWith(sep) ? folder : folder + sep);
  return folders.filter(holds).sort((a, b) => b.length - a.length)[0] ?? null;
}

// Where this server's comments go, told to the plugin too, so every session can say when a server's comments reach
// nobody.
async function where(request: Request): Promise<{ cwd: string; to: string | null }> {
  const cwd = await realpath(process.cwd());
  const to = await listenerFor(cwd);
  const server = { cwd, origin: new URL(request.url).origin, to, at: Date.now() };
  await mkdir(`${REGISTRY}/servers`, { recursive: true })
    .then(() => writeFile(`${REGISTRY}/servers/${encodeURIComponent(cwd)}.json`, JSON.stringify(server)))
    .catch(() => {});
  return { cwd, to };
}

export async function GET(request: Request) {
  if (!isDev()) return new Response(null, { status: 404 });
  return Response.json(await where(request));
}

export async function POST(request: Request) {
  if (!isDev()) return new Response(null, { status: 404 });
  const form = await request.formData().catch(() => null);
  if (!form) return bad(400, "bad_request", "Send the comment as a form.");
  const field = (name: string) => String(form.get(name) ?? "");
  const comment = field("comment");
  const files = form.getAll("image").filter((f): f is File => f instanceof File && f.size > 0);
  if (!comment.trim() && !files.length) return bad(400, "bad_request", "Comment is empty.");
  if (files.length > MAX_IMAGES) return bad(400, "too_many_images", `Attach ${MAX_IMAGES} images at most.`);
  const wrong = files.find((f) => !KINDS[f.type] || f.size > MAX_BYTES);
  if (wrong) return bad(400, "bad_image", `${wrong.name}: PNG, JPEG, GIF or WebP up to 10 MB.`);

  const { cwd, to } = await where(request);
  if (!to)
    return bad(
      503,
      "not_listening",
      `No Claude session reads comments for ${cwd}. Open Claude Code there (Comment Mod 0.5.0 or later), or start the server from the session's folder.`,
    );

  const at = new Date().toISOString();
  const stamp = at.replace(/[:.]/g, "-") + "-" + Math.random().toString(36).slice(2, 6);
  await mkdir(`${to}/.scratch/preview-comments`, { recursive: true });
  const images = await Promise.all(
    files.map(async (f, i) => {
      const name = `.scratch/preview-comments/${stamp}-${i + 1}.${KINDS[f.type]}`;
      await writeFile(`${to}/${name}`, Buffer.from(await f.arrayBuffer()));
      return name;
    }),
  );

  const line = {
    at,
    path: field("path"),
    selector: field("selector"),
    text: field("text").slice(0, 200),
    comment: comment.slice(0, 4000),
    ...(images.length ? { images } : {}),
    ...(cwd !== to ? { server: cwd } : {}),
  };
  await appendFile(`${to}/.scratch/preview-comments.jsonl`, JSON.stringify(line) + "\n");
  return Response.json({ ok: true, to });
}
