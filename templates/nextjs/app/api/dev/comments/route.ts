import { appendFile, mkdir, writeFile } from "node:fs/promises";

// Dev only: the comment overlay (app/dev-comments.tsx) posts here, and the Claude Browser Comment Mod plugin reads the file and
// hands each new line to Claude. Gone outside `next dev`.
// The overlay sends a form: the comment's fields, and an `image` file for each reference picture attached. Each is
// saved under .scratch/preview-comments/ and named on the line, where the plugin points Claude at it.

const KINDS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const MAX_IMAGES = 6;
const MAX_BYTES = 10 * 1024 * 1024;

const bad = (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status });

export async function POST(request: Request) {
  if (process.env.NODE_ENV !== "development") return new Response(null, { status: 404 });
  const form = await request.formData().catch(() => null);
  if (!form) return bad(400, "bad_request", "Send the comment as a form.");
  const field = (name: string) => String(form.get(name) ?? "");
  const comment = field("comment");
  const files = form.getAll("image").filter((f): f is File => f instanceof File && f.size > 0);
  if (!comment.trim() && !files.length) return bad(400, "bad_request", "Comment is empty.");
  if (files.length > MAX_IMAGES) return bad(400, "too_many_images", `Attach ${MAX_IMAGES} images at most.`);
  const wrong = files.find((f) => !KINDS[f.type] || f.size > MAX_BYTES);
  if (wrong) return bad(400, "bad_image", `${wrong.name}: PNG, JPEG, GIF or WebP up to 10 MB.`);

  const at = new Date().toISOString();
  const stamp = at.replace(/[:.]/g, "-") + "-" + Math.random().toString(36).slice(2, 6);
  await mkdir(".scratch/preview-comments", { recursive: true });
  const images = await Promise.all(
    files.map(async (f, i) => {
      const name = `.scratch/preview-comments/${stamp}-${i + 1}.${KINDS[f.type]}`;
      await writeFile(name, Buffer.from(await f.arrayBuffer()));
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
  };
  await appendFile(".scratch/preview-comments.jsonl", JSON.stringify(line) + "\n");
  return Response.json({ ok: true });
}
