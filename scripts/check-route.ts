// Runs the overlay's route (templates/nextjs/app/api/dev/comments/route.ts) as `next dev` would, with no Next.js:
//   node scripts/check-route.ts
// Node 22.18 or later (it strips the types). Everything happens under a temporary HOME and temporary folders, removed
// at the end. It checks the 2026-12-02 failure: a dev server whose folder is not the session's must either deliver to
// a folder a session reads, or refuse the comment visibly; never write a file nobody reads.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = await realpath(await mkdtemp(join(tmpdir(), "comment-mod-check-")));
const home = join(root, "home");
const project = join(root, "PlayerboxOS"); // the session's folder
const worktree = join(root, "scratchpad", "pr-219"); // where the dev server runs
const sub = join(project, "apps", "web"); // a server started in a subfolder of the project
for (const dir of [home, project, worktree, sub]) await mkdir(dir, { recursive: true });

process.env.HOME = home;
(process.env as Record<string, string>).NODE_ENV = "development";
const route = await import("../templates/nextjs/app/api/dev/comments/route.ts");
const registry = join(home, ".claude", "comment-mod");
const file = (folder: string) => join(folder, ".scratch", "preview-comments.jsonl");

// What the plugin writes every 2 seconds for each folder a session reads (hooks/listen.ts heartbeat).
const listen = async (folder: string, at = Date.now()) => {
  await mkdir(join(registry, "listening"), { recursive: true });
  await writeFile(join(registry, "listening", `${encodeURIComponent(folder)}.json`), JSON.stringify({ folder, session: "s", at }));
};
const post = async (cwd: string, comment: string) => {
  process.chdir(cwd);
  const form = new FormData();
  for (const [k, v] of Object.entries({ path: "/orders", selector: "main > h1", text: "Orders", comment })) form.set(k, v);
  const res: Response = await route.POST(new Request("http://localhost:3181/api/dev/comments", { method: "POST", body: form }));
  return { status: res.status, body: await res.json() };
};
const get = async (cwd: string) => {
  process.chdir(cwd);
  return (await route.GET(new Request("http://localhost:3181/api/dev/comments"))).json();
};
const check = async (name: string, run: () => Promise<void>) => {
  await run();
  console.log(`ok - ${name}`);
};

try {
  await check("no session anywhere: refused, nothing written", async () => {
    const { status, body } = await post(worktree, "one");
    assert.equal(status, 503);
    assert.equal(body.error.code, "not_listening");
    assert.match(body.error.message, /No Claude session reads comments for .*pr-219/);
    assert.equal(existsSync(file(worktree)), false);
  });

  await check("the 2026-12-02 case: session reads the project, server runs in another folder: refused, not lost", async () => {
    await listen(project);
    assert.deepEqual(await get(worktree), { cwd: worktree, to: null });
    const { status } = await post(worktree, "two");
    assert.equal(status, 503);
    assert.equal(existsSync(file(worktree)), false);
    assert.equal(existsSync(file(project)), false);
    // …and every session's status turns orange: the server is listed with no reader.
    const server = JSON.parse(await readFile(join(registry, "servers", `${encodeURIComponent(worktree)}.json`), "utf8"));
    assert.equal(server.to, null);
    assert.equal(server.origin, "http://localhost:3181");
  });

  await check("a session reads the worktree (the plugin adopts a git worktree of its repo): delivered there", async () => {
    await listen(worktree);
    assert.deepEqual(await get(worktree), { cwd: worktree, to: worktree });
    const { status, body } = await post(worktree, "three");
    assert.equal(status, 200);
    assert.equal(body.to, worktree);
    assert.equal(JSON.parse(await readFile(file(worktree), "utf8")).comment, "three");
  });

  await check("a server in a subfolder of the session's folder: delivered to the session's folder, naming the server", async () => {
    const { status, body } = await post(sub, "four");
    assert.equal(status, 200);
    assert.equal(body.to, project);
    const line = JSON.parse(await readFile(file(project), "utf8"));
    assert.equal(line.comment, "four");
    assert.equal(line.server, sub);
    assert.equal(existsSync(file(sub)), false);
  });

  await check("a session that stopped (stale entry): refused again", async () => {
    await listen(worktree, Date.now() - 60_000);
    assert.equal((await post(worktree, "five")).status, 503);
    assert.equal((await readFile(file(worktree), "utf8")).trim().split("\n").length, 1);
  });

  console.log("all route checks passed");
} finally {
  process.chdir(tmpdir());
  await rm(root, { recursive: true, force: true });
}
