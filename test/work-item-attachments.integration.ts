import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { createUser } from "../src/auth/users.ts";
import { config } from "../src/config.ts";
import { one, pool } from "../src/db/pool.ts";
import { handle } from "../src/http/app.ts";
import { UI_CSP } from "../src/http/securityHeaders.ts";

/** A work item's files live on another host; the UI gets them through this server, as the item's owner. */
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
let app: Server;
let files: Server;
let base: string;
let itemId: number;
const fetched: string[] = [];
const sessions: Record<string, { cookie: string }> = {};

const listen = (s: Server) =>
  new Promise<string>((resolve) =>
    s.listen(0, "127.0.0.1", () =>
      resolve(`http://127.0.0.1:${(s.address() as { port: number }).port}`),
    ),
  );
const get = (path: string, as = "owner") =>
  fetch(base + path, { headers: sessions[as], signal: AbortSignal.timeout(15_000) });

before(async () => {
  files = createServer((req, res) => {
    fetched.push(req.url!);
    if (req.url === "/task/26/shot.png") {
      res.writeHead(200, { "Content-Type": "text/html" }); // a wrong type from the host is not trusted
      return res.end(PNG);
    }
    if (req.url === "/task/26/notes.html") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<script>alert(1)</script>");
    }
    res.writeHead(404);
    res.end();
  });
  config.fileBaseUrl = `${await listen(files)}/`;
  app = createServer(handle);
  base = await listen(app);
  for (const name of ["owner", "other"]) {
    const username = `attach-${name}`;
    await createUser({ username, password: "attachment-test-password", role: "dev" });
    const login = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: "attachment-test-password" }),
    });
    sessions[name] = { cookie: login.headers.get("set-cookie")?.split(";")[0] ?? "" };
  }
  itemId = Number(
    (await one<{ id: number }>(
      pool,
      `INSERT INTO work_items (code, source, title, owner_id, payload)
       VALUES ('ATT-1', 'manual', 'with files', (SELECT id FROM users WHERE username = 'attach-owner'), $1)
       RETURNING id`,
      [
        JSON.stringify({
          note_files: [
            "task/26/shot.png",
            "task/26/notes.html",
            "../../etc/passwd",
            "https://elsewhere.example/x.png",
            "task/26/missing.png",
          ],
        }),
      ],
    ))!.id,
  );
});

after(async () => {
  for (const s of [app, files]) await new Promise<void>((resolve) => s.close(() => resolve()));
  await pool.end();
});

test("attachment links point at this server, which the page's image policy allows", async () => {
  assert.match(UI_CSP, /img-src 'self'/);
  const detail = await (await get(`/api/work-items/${itemId}`)).json();
  // Paths that are not plain files below the file host are not offered at all.
  assert.deepEqual(detail.attachments, [
    { name: "shot.png", url: `/api/work-items/${itemId}/attachments/0` },
    { name: "notes.html", url: `/api/work-items/${itemId}/attachments/1` },
    { name: "missing.png", url: `/api/work-items/${itemId}/attachments/2` },
  ]);
});

test("an image is served as an image; anything else is a download that cannot run in this origin", async () => {
  const image = await get(`/api/work-items/${itemId}/attachments/0`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.match(image.headers.get("content-disposition") ?? "", /^inline/);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), PNG);
  assert.equal(fetched.at(-1), "/task/26/shot.png");

  const page = await get(`/api/work-items/${itemId}/attachments/1`);
  assert.equal(page.headers.get("content-type"), "application/octet-stream");
  assert.match(page.headers.get("content-disposition") ?? "", /^attachment/);
  assert.equal(page.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
});

test("only the owner gets a file, and only a file of that item", async () => {
  const before = fetched.length;
  assert.notEqual((await get(`/api/work-items/${itemId}/attachments/0`, "other")).status, 200);
  assert.equal(
    (await fetch(`${base}/api/work-items/${itemId}/attachments/0`)).status,
    401,
    "no session",
  );
  assert.equal((await get(`/api/work-items/${itemId}/attachments/9`)).status, 404);
  assert.equal(fetched.length, before, "the file host was not asked");
  assert.equal((await get(`/api/work-items/${itemId}/attachments/2`)).status, 404, "gone upstream");
});
