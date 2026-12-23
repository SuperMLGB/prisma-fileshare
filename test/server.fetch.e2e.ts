// 端到端验证脚本：跑真实的 server.ts（数据库和桶用本地假服务代替），
// 验证「链接转存」的登录校验、事件流、入库、首页展示、分享直链下载、删除清理、并发限制。
// 运行方式：bun --preload ./test/helpers/preload.ts ./test/server.fetch.e2e.ts
process.env.FS_ALLOW_PRIVATE_FETCH = "1"; // 允许转存 127.0.0.1 上的测试文件服务
process.env.FS_DB_TIMEOUTS = "150,300"; // 缩短数据库重试超时，方便测休眠唤醒场景
import { state } from "./helpers/state.ts";

const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");
state.adminPasswordHash = sha("secret");
const ADMIN_COOKIE = `fs_admin=${sha("admin:" + state.adminPasswordHash)}`;

// ---- 模拟的远程文件服务器 ----
const remoteServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 30,
  fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/hello.txt") {
      return new Response("hello 世界\n", {
        headers: { "content-type": "text/plain; charset=utf-8", "content-disposition": 'attachment; filename="greeting.txt"' },
      });
    }
    if (u.pathname === "/report") {
      return new Response("REPORT-DATA", {
        headers: { "content-type": "application/pdf", "content-disposition": "attachment; filename*=UTF-8''%E5%B9%B4%E6%8A%A5.pdf" },
      });
    }
    if (u.pathname === "/slow.bin") {
      const stream = new ReadableStream({
        async start(c) {
          for (let i = 0; i < 10; i++) {
            c.enqueue(new Uint8Array(100).fill(i));
            await Bun.sleep(100);
          }
          c.close();
        },
      });
      return new Response(stream);
    }
    if (u.pathname === "/debrid-single") return new Response("SINGLE-DATA", { headers: { "content-type": "application/octet-stream" } });
    if (u.pathname === "/debrid-small") return new Response("SMALL", { headers: { "content-type": "text/plain" } });
    if (u.pathname === "/test.torrent") return new Response("d8:announce19:http://tracker.test4:infod6:lengthi5e4:name9:hello.txt12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaaee", { headers: { "content-type": "application/x-bittorrent" } });
    if (u.pathname === "/fake.torrent") return new Response("<html>not a torrent</html>", { headers: { "content-type": "text/html" } });
    return new Response("nope", { status: 404 });
  },
});
const remoteBase = `http://127.0.0.1:${remoteServer.port}`;

// ---- 模拟 Real-Debrid 解析服务 ----
const rdTorrents = new Map<string, any>();
let rdSeq = 0;
const rdServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const p = u.pathname.replace(/^\/rest\/1\.0/, "");
    const auth = req.headers.get("authorization");
    if (auth !== "Bearer RD_TEST_TOKEN") {
      return Response.json({ error: "bad_token", error_code: 8 }, { status: 401 });
    }
    if (req.method === "GET" && p === "/user") return Response.json({ username: "tester", type: "premium", premium: 999 });
    if (req.method === "POST" && p === "/torrents/addMagnet") {
      const form = new URLSearchParams(await req.text());
      const magnet = form.get("magnet") ?? "";
      const id = "T" + ++rdSeq;
      let files: any[] = [];
      let kind = "";
      if (magnet.includes("SINGLE")) {
        kind = "single";
        files = [{ id: 1, path: "/single.txt", bytes: 11, selected: 0 }];
      } else if (magnet.includes("MULTI")) {
        kind = "multi";
        files = [
          { id: 1, path: "/big.mkv", bytes: 500, selected: 0 },
          { id: 2, path: "/small.txt", bytes: 5, selected: 0 },
        ];
      } else if (magnet.includes("HUGE")) {
        kind = "huge";
        files = [{ id: 1, path: "/huge.iso", bytes: 2 * 1024 * 1024 * 1024, selected: 0 }];
      } else {
        kind = "dead";
        files = [];
      }
      rdTorrents.set(id, { id, kind, filename: kind, status: kind === "dead" ? "dead" : "waiting_files_selection", progress: 0, files, links: [], polls: 0 });
      return Response.json({ id, uri: "https://rd.test/torrents/" + id }, { status: 201 });
    }
    if (req.method === "PUT" && p === "/torrents/addTorrent") {
      const bytes = new Uint8Array(await req.arrayBuffer());
      const id = "T" + ++rdSeq;
      if (bytes[0] !== 0x64) return Response.json({ error: "bad_torrent", error_code: 30 }, { status: 400 });
      rdTorrents.set(id, { id, kind: "torrent", filename: "from-torrent", status: "waiting_files_selection", progress: 0, files: [{ id: 1, path: "/torrent.txt", bytes: 5, selected: 0 }], links: [], polls: 0 });
      return Response.json({ id, uri: "https://rd.test/torrents/" + id }, { status: 201 });
    }
    let m: RegExpMatchArray | null;
    if (req.method === "GET" && (m = p.match(/^\/torrents\/info\/(.+)$/))) {
      const t = rdTorrents.get(decodeURIComponent(m[1]!));
      if (!t) return Response.json({ error: "resource_not_found", error_code: 7 }, { status: 404 });
      if (t.kind === "dead") return Response.json({ id: t.id, filename: "x", status: "dead", progress: 0, files: [], links: [] });
      if (t.status === "downloaded") return Response.json({ id: t.id, filename: t.filename, status: "downloaded", progress: 100, files: t.files, links: t.links });
      if (t.status === "downloading") {
        t.polls++;
        if (t.polls >= 2) {
          t.status = "downloaded";
          t.links = t.files.filter((f: any) => f.selected === 1).map((f: any) => "https://hoster.example/" + t.id + "/" + f.id);
          return Response.json({ id: t.id, filename: t.filename, status: "downloaded", progress: 100, files: t.files, links: t.links });
        }
        return Response.json({ id: t.id, filename: t.filename, status: "downloading", progress: 50, files: t.files, links: [] });
      }
      return Response.json({ id: t.id, filename: t.filename, status: t.status, progress: 0, files: t.files, links: [] });
    }
    if (req.method === "POST" && (m = p.match(/^\/torrents\/selectFiles\/(.+)$/))) {
      const t = rdTorrents.get(decodeURIComponent(m[1]!));
      if (!t) return new Response(null, { status: 404 });
      const form = new URLSearchParams(await req.text());
      const ids = (form.get("files") ?? "").split(",").filter(Boolean);
      for (const f of t.files) f.selected = ids.includes(String(f.id)) ? 1 : 0;
      t.status = "downloading";
      return new Response(null, { status: 204 });
    }
    if (req.method === "POST" && p === "/unrestrict/link") {
      const form = new URLSearchParams(await req.text());
      const link = form.get("link") ?? "";
      const hm = link.match(/^https:\/\/hoster\.example\/([^/]+)\/(\d+)$/);
      if (hm) {
        const t = rdTorrents.get(hm[1]!);
        const f = t?.files.find((x: any) => String(x.id) === hm[2]);
        if (!f) return Response.json({ error: "unavailable_file", error_code: 24 }, { status: 400 });
        const name = String(f.path).split("/").pop();
        const dl = name === "small.txt" ? remoteBase + "/debrid-small" : remoteBase + "/debrid-single";
        return Response.json({ filename: name, filesize: f.bytes, download: dl, link });
      }
      if (link === remoteBase + "/unlock-me") {
        return Response.json({ filename: "unlocked.txt", filesize: Buffer.byteLength("hello 世界\n"), download: remoteBase + "/hello.txt", link });
      }
      return Response.json({ error: "unsupported_hoster", error_code: 16 }, { status: 400 });
    }
    return new Response("rd unexpected " + req.method + " " + p, { status: 404 });
  },
});
process.env.FS_RD_BASE = `http://127.0.0.1:${rdServer.port}/rest/1.0`;

// ---- 模拟的桶存储（S3 兼容接口的最小子集） ----
const bucketServer = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 30,
  async fetch(req) {
    const u = new URL(req.url);
    const segs = u.pathname.split("/").filter(Boolean);
    const key = segs[segs.length - 1] ?? "";
    try {
      if (req.method === "PUT") {
        const bytes = new Uint8Array(await req.arrayBuffer());
        state.bucket.set(key, bytes);
        return new Response(null, { status: 200 });
      }
      if (req.method === "HEAD") {
        const b = state.bucket.get(key);
        return new Response(null, {
          status: b ? 200 : 404,
          headers: b ? { "content-length": String(b.byteLength), "content-type": "application/octet-stream" } : {},
        });
      }
      if (req.method === "GET") {
        const b = state.bucket.get(key);
        return b ? new Response(b, { headers: { "content-type": "application/octet-stream" } }) : new Response("no", { status: 404 });
      }
      if (req.method === "DELETE") {
        state.bucketDeleted.push(key);
        state.bucket.delete(key);
        return new Response(null, { status: 204 });
      }
    } catch {
      return new Response("bucket err", { status: 400 });
    }
    return new Response("no", { status: 404 });
  },
});
process.env.FAKE_BUCKET_URL = `http://127.0.0.1:${bucketServer.port}`;

// ---- 启动真实 server.ts，拿到它监听的端口 ----
const origServe = Bun.serve.bind(Bun);
let app: { port: number; stop: (force?: boolean) => void } | null = null;
(Bun as any).serve = ((opts: any) => {
  app = origServe({ ...opts, port: 0 });
  return app;
}) as any;
await import("../src/server.ts");
const base = () => `http://127.0.0.1:${app!.port}`;

// ---- 极简测试框架 ----
let passed = 0;
const failed: string[] = [];
function check(cond: unknown, msg: string) {
  if (!cond) throw new Error("断言失败：" + msg);
}
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log("  (pass)", name);
  } catch (e) {
    failed.push(name);
    console.log("  (fail)", name, "\n    " + ((e as Error).stack ?? String(e)).split("\n").slice(0, 3).join("\n    "));
  }
}

function authed(extra: Record<string, string> = {}) {
  return { cookie: ADMIN_COOKIE, ...extra };
}

function postFetch(url: string, opts: { name?: string; cookie?: boolean } = {}) {
  return fetch(base() + "/fetch-url", {
    method: "POST",
    headers: { "content-type": "application/json", ...(opts.cookie === false ? {} : authed()) },
    body: JSON.stringify({ url, name: opts.name ?? "" }),
  });
}

async function readEvents(res: Response) {
  const text = await res.text();
  return text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, any>);
}

console.log("链接转存端到端验证：");

await test("未登录：首页看不到转存入口，接口返回 401", async () => {
  const html = await (await fetch(base() + "/")).text();
  check(!html.includes('id="url-input"'), "未登录首页不应出现转存输入框");
  const r = await postFetch(remoteBase + "/hello.txt", { cookie: false });
  check(r.status === 401, "未登录应返回 401，实际 " + r.status);
  check(String((await r.json()).error).includes("登录"), "错误提示应提到登录");
});

// 检查渲染后的页面里每段内联 <script> 都能被浏览器正常解析（模板字符串转义踩过坑）
function checkInlineScripts(html: string) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  check(scripts.length >= 2, "首页应有多段内联脚本，实际 " + scripts.length);
  scripts.forEach((code, i) => {
    try {
      new Function(code);
    } catch (e) {
      const msg = (e as Error).message;
      const idx = code.search(/https\?:|indexOf\(/);
      throw new Error(`第 ${i + 1} 段内联脚本语法错误：${msg}` + (idx >= 0 ? `（附近：${JSON.stringify(code.slice(Math.max(0, idx - 40), idx + 60))}）` : ""));
    }
  });
}

// 用最小 DOM 桩把首页脚本真正跑一遍，确认初始化不抛异常、事件都绑上了
function smokeRunHomeScript(html: string) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  const home = scripts[scripts.length - 1]!;
  const listeners: string[] = [];
  const makeEl = (id: string) => ({
    id,
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string>,
    textContent: "",
    innerHTML: "",
    value: "",
    disabled: false,
    classList: { add() {}, remove() {} },
    addEventListener(type: string) {
      listeners.push(id + ":" + type);
    },
    click() {},
    focus() {},
  });
  const document = {
    getElementById: (id: string) => makeEl(id),
    querySelector: () => null,
    addEventListener() {},
  };
  const location = { origin: "http://example.test", reload() {} };
  const navigator = { clipboard: { writeText: async () => {} } };
  new Function("document", "location", "navigator", home)(document, location, navigator);
  check(listeners.includes("drop:click"), "上传区点击事件应已绑定");
  check(listeners.includes("drop:drop"), "拖拽上传事件应已绑定");
  check(listeners.includes("file:change"), "文件选择事件应已绑定");
  check(listeners.includes("url-input:keydown"), "链接输入框回车事件应已绑定");
  check(listeners.includes("url-btn:click") || html.includes('onclick="fetchUrl()"'), "转存按钮应已绑定点击事件");
  check(listeners.includes("url-cancel:click") || html.includes('onclick="cancelFetchUrl()"'), "取消按钮应已绑定点击事件");
}

await test("登录后：首页有链接转存入口，且渲染出的内联脚本语法正确", async () => {
  const html = await (await fetch(base() + "/", { headers: authed() })).text();
  check(html.includes('id="url-input"'), "应有 url-input 输入框");
  check(html.includes('id="url-name"'), "应有 url-name 输入框");
  check(html.includes("转存到网盘"), "应有转存按钮文案");
  check(html.includes('id="url-cancel"'), "应有取消按钮");
  check(html.includes("cancelFetchUrl"), "应有取消转存的函数");
  check(html.includes("async function fetchUrl()"), "应有前端 fetchUrl 函数");
  checkInlineScripts(html);
  smokeRunHomeScript(html);
});

await test("非法链接直接 400，不进事件流", async () => {
  for (const bad of ["file:///etc/passwd", "ftp://example.com/a", "not-a-url", ""]) {
    const r = await postFetch(bad);
    check(r.status === 400, `链接 ${JSON.stringify(bad)} 应返回 400，实际 ${r.status}`);
    const j = await r.json();
    check(typeof j.error === "string" && j.error.length > 0, "应返回 error 文案");
  }
});

let firstDone: Record<string, any> = {};

await test("转存成功：NDJSON 事件流 → 写入桶 → 入库 → 首页可见 → 分享直链能下载", async () => {
  const res = await postFetch(remoteBase + "/hello.txt");
  check(res.status === 200, "应返回 200，实际 " + res.status);
  check(String(res.headers.get("content-type")).includes("application/x-ndjson"), "content-type 应为 ndjson");
  const events = await readEvents(res);
  const types = events.map((e) => e.type);
  check(types[0] === "start", "第一条事件应是 start");
  check(types.includes("progress"), "应有 progress 事件");
  check(types.at(-1) === "done", "最后一条事件应是 done，实际 " + types.at(-1));
  const done = events.at(-1)!;
  firstDone = done;
  check(done.name === "greeting.txt", "文件名应取自 Content-Disposition，实际 " + done.name);
  check(done.size === Buffer.byteLength("hello 世界\n"), "大小不对");
  check(done.url === "/f/" + done.id, "url 不对");

  check(state.inserted.length === 1, "应写入 1 条记录");
  const ins = state.inserted[0]!;
  check(ins.id === done.id && ins.name === "greeting.txt" && ins.mime === "text/plain" && ins.size === Buffer.byteLength("hello 世界\n"), "入库字段不对: " + JSON.stringify(ins));
  check(Buffer.from(state.bucket.get(done.id)!).toString("utf8") === "hello 世界\n", "桶里字节不一致");

  const html = await (await fetch(base() + "/", { headers: authed() })).text();
  check(html.includes("greeting.txt"), "首页应显示新文件");
  check(html.includes(done.id), "首页应包含文件 id");

  const dl = await fetch(base() + done.url + "?dl=1", { redirect: "manual" });
  check(dl.status === 302, "下载应 302 到桶，实际 " + dl.status);
  const loc = dl.headers.get("location")!;
  check(loc.includes(String(bucketServer.port)), "跳转地址应指向桶: " + loc);
  const fileRes = await fetch(loc);
  check(fileRes.status === 200, "从桶取文件应 200");
  check((await fileRes.text()) === "hello 世界\n", "下载内容不一致");
});

await test("手动文件名优先；不填时用 Content-Disposition 里的中文名", async () => {
  const r1 = await postFetch(remoteBase + "/report", { name: "我的 年报.pdf" });
  const d1 = (await readEvents(r1)).at(-1)!;
  check(d1.type === "done", "应成功，实际 " + JSON.stringify(d1));
  check(d1.name === "我的 年报.pdf", "应使用手动文件名，实际 " + d1.name);
  check(state.inserted[1]!.name === "我的 年报.pdf" && state.inserted[1]!.mime === "application/pdf", "入库字段不对");

  const r2 = await postFetch(remoteBase + "/report");
  const d2 = (await readEvents(r2)).at(-1)!;
  check(d2.type === "done", "应成功");
  check(d2.name === "年报.pdf", "应解析出中文名 年报.pdf，实际 " + d2.name);
});

await test("远程 404：事件流返回 error，桶里不残留半截文件", async () => {
  const before = state.bucket.size;
  const res = await postFetch(remoteBase + "/missing");
  check(res.status === 200, "响应头已发出，应是 200");
  const last = (await readEvents(res)).at(-1)!;
  check(last.type === "error", "最后应是 error 事件");
  check(String(last.error).includes("404"), "错误应提到 404: " + last.error);
  check(state.bucket.size === before, "桶里不应新增对象");
  check(state.bucketDeleted.length > 0, "应调用过桶删除清理");
});

await test("进度事件实时推送：start 先到，done 等下载完才到", async () => {
  const t0 = Date.now();
  const res = await postFetch(remoteBase + "/slow.bin");
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let firstAt = 0;
  let doneAt = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    if (!firstAt && buf.includes('"type":"start"')) firstAt = Date.now() - t0;
    if (buf.includes('"type":"done"')) doneAt = Date.now() - t0;
  }
  check(firstAt > 0 && firstAt < 700, "第一条事件应很快到达，实际 " + firstAt + "ms");
  check(doneAt > 800, "done 应在慢下载完成后才到，实际 " + doneAt + "ms");
  check(doneAt - firstAt > 300, "首事件与完成之间应有明显间隔（说明是流式推送），实际 " + (doneAt - firstAt) + "ms");
});

await test("浏览器中途断开（点取消/关页面）：服务端中止任务并清理，不写入数据库", async () => {
  const insertedBefore = state.inserted.length;
  const deletedBefore = state.bucketDeleted.length;
  const bigBefore = [...state.bucket.values()].filter((b) => b.byteLength === 1000).length;
  const ac = new AbortController();
  const res = await fetch(base() + "/fetch-url", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed() },
    body: JSON.stringify({ url: remoteBase + "/slow.bin" }),
    signal: ac.signal,
  });
  const reader = res.body!.getReader();
  await reader.read(); // 读到第一条事件后断开
  ac.abort();
  await Bun.sleep(500);
  check(state.inserted.length === insertedBefore, "取消后不应写入数据库");
  check(state.bucketDeleted.length > deletedBefore, "取消后应删除桶里的半截文件");
  const bigAfter = [...state.bucket.values()].filter((b) => b.byteLength === 1000).length;
  check(bigAfter === bigBefore, "桶里不应残留被取消的文件（1000 字节对象数量应不变）");
});

await test("同时最多 3 个转存任务，第 4 个返回 429；结束后恢复", async () => {
  const p1 = postFetch(remoteBase + "/slow.bin");
  const p2 = postFetch(remoteBase + "/slow.bin");
  const p3 = postFetch(remoteBase + "/slow.bin");
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  check([r1.status, r2.status, r3.status].every((s) => s === 200), "前三个应都是 200: " + [r1.status, r2.status, r3.status].join(","));
  const r4 = await postFetch(remoteBase + "/slow.bin");
  check(r4.status === 429, "第 4 个应返回 429，实际 " + r4.status);
  check(String((await r4.json()).error).includes("太多"), "应提示任务太多");
  for (const r of [r1, r2, r3]) {
    const last = (await readEvents(r)).at(-1)!;
    check(last.type === "done", "慢任务应成功，实际 " + JSON.stringify(last));
  }
  const r5 = await postFetch(remoteBase + "/hello.txt");
  check(r5.status === 200, "计数应恢复，实际 " + r5.status);
  check((await readEvents(r5)).at(-1)!.type === "done", "恢复后应能转存成功");
});

await test("数据库首次查询抛错（旧连接失效）：自动换新连接重试，首页正常打开", async () => {
  const clientsBefore = state.sqlClients;
  state.failNextQuery = 1;
  const r = await fetch(base() + "/", { headers: authed() });
  const html = await r.text();
  check(r.status === 200, "应自动重试成功返回 200，实际 " + r.status);
  check(html.includes("greeting.txt"), "首页应正常渲染文件列表");
  check(state.sqlClients > clientsBefore, "应创建了新的数据库连接");
  check(state.failNextQuery === 0, "模拟的失败应已被消费");
});

await test("数据库查询卡死（休眠后旧连接不响应）：超时后换新连接重试成功", async () => {
  state.hangNextQuery = 1;
  const t0 = Date.now();
  const r = await fetch(base() + "/", { headers: authed() });
  const html = await r.text();
  const cost = Date.now() - t0;
  check(r.status === 200, "应重试成功返回 200，实际 " + r.status);
  check(html.includes("greeting.txt"), "首页应正常渲染");
  check(cost >= 120 && cost < 3000, "应先等满第一次超时再重试，耗时 " + cost + "ms");
});

await test("数据库一直连不上：返回友好的 503 提示页（不再干等 60 秒变 504）", async () => {
  state.hangNextQuery = 5; // 两次尝试都卡死
  const r = await fetch(base() + "/", { headers: authed() });
  const html = await r.text();
  check(r.status === 503, "应返回 503，实际 " + r.status);
  check(html.includes("数据库正在唤醒"), "应显示数据库唤醒提示");
  check(html.includes("刷新重试"), "应有重试按钮");
  state.hangNextQuery = 0;
  // 恢复后再请求应正常
  const ok = await fetch(base() + "/", { headers: authed() });
  check(ok.status === 200, "数据库恢复后应返回 200，实际 " + ok.status);
});

await test("删除转存的文件：数据库和桶里的对象一起清掉", async () => {
  const r = await postFetch(remoteBase + "/hello.txt");
  const done = (await readEvents(r)).at(-1)!;
  check(done.type === "done", "应转存成功");
  check(state.files.has(done.id), "数据库应有记录");
  check(state.bucket.has(done.id), "桶里应有对象");
  const del = await fetch(base() + "/delete/" + done.id, { method: "POST", headers: authed(), redirect: "manual" });
  check(del.status === 303, "删除应 303，实际 " + del.status);
  check(!state.files.has(done.id), "数据库记录应删除");
  check(!state.bucket.has(done.id), "桶里对象应删除");
  check(state.dbDeleted.includes(done.id), "应执行过 DELETE FROM file_meta");
});

// ===================== 解析服务（磁力 / 种子 / 网盘链接） =====================

async function postJson(path: string, body: unknown, opts: { cookie?: boolean } = {}) {
  return fetch(base() + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(opts.cookie === false ? {} : authed()) },
    body: JSON.stringify(body),
  });
}

await test("本机浏览器下载（WebTorrent）：入口、引擎脚本、种子代取、取消上传清理", async () => {
  const html = await (await fetch(base() + "/", { headers: authed() })).text();
  check(html.includes('id="local-btn"'), "首页应有「本机下载」按钮");
  check(html.includes("async function localFetch()"), "应有前端 localFetch 函数");
  check(html.includes("loadWebTorrent"), "应动态加载 WebTorrent 引擎");

  const lib = await fetch(base() + "/preview-lib/webtorrent.js");
  check(lib.status === 200, "WebTorrent 引擎脚本应 200，实际 " + lib.status);
  const libText = await lib.text();
  check(libText.includes("WebTorrent") && libText.length > 100000, "引擎脚本内容不对，长度 " + libText.length);

  // 未登录不能调用
  const noAuth = await postJson("/torrent-file", { url: remoteBase + "/test.torrent" }, { cookie: false });
  check(noAuth.status === 401, "未登录 /torrent-file 应 401，实际 " + noAuth.status);
  const noAuthAbort = await postJson("/abort-upload", { id: "abc" }, { cookie: false });
  check(noAuthAbort.status === 401, "未登录 /abort-upload 应 401，实际 " + noAuthAbort.status);

  // 种子链接由服务器代取并解析成 magnet（绕开浏览器跨域，浏览器端 WebTorrent 只认 magnet）
  const tf = await postJson("/torrent-file", { url: remoteBase + "/test.torrent" });
  check(tf.status === 200, "代取种子应 200，实际 " + tf.status);
  const tfj = await tf.json();
  check(tfj.infoHash === "437508178ef8f5a1abf3d9a5f3fd797f28a4d86e", "infoHash 不对: " + JSON.stringify(tfj));
  check(String(tfj.magnet).startsWith("magnet:?xt=urn:btih:" + tfj.infoHash) && tfj.magnet.includes("dn=hello.txt"), "magnet 不对: " + tfj.magnet);
  check(tfj.name === "hello.txt", "种子名不对: " + tfj.name);
  const tfBad = await postJson("/torrent-file", { url: remoteBase + "/fake.torrent" });
  check(tfBad.status === 400, "不是种子的链接应 400，实际 " + tfBad.status);

  // 上传中途取消：删掉桶里半截对象，不入库
  const ur = await (await postJson("/upload-url", { name: "abort-test.bin", type: "application/octet-stream", size: 5 })).json();
  const put = await fetch(ur.url, { method: "PUT", body: new Uint8Array([1, 2, 3, 4, 5]) });
  check(put.ok, "假桶 PUT 应成功");
  check(state.bucket.has(ur.id), "桶里应有半截对象");
  const ab = await postJson("/abort-upload", { id: ur.id });
  check(ab.status === 200, "取消上传清理应 200，实际 " + ab.status);
  check(!state.bucket.has(ur.id), "桶里半截对象应被删除");
  check(!state.files.has(ur.id), "不应写入数据库");

  // 已完成入库的文件不允许被清理接口删掉
  const ur2 = await (await postJson("/upload-url", { name: "keep-test.bin", type: "application/octet-stream", size: 3 })).json();
  await fetch(ur2.url, { method: "PUT", body: new Uint8Array([1, 2, 3]) });
  const comp = await postJson("/complete", { id: ur2.id, name: "keep-test.bin", type: "application/octet-stream", size: 3 });
  check(comp.status === 200, "complete 应 200");
  const ab2 = await postJson("/abort-upload", { id: ur2.id });
  check(ab2.status === 400, "已入库文件不应被清理，实际 " + ab2.status);
  check(state.bucket.has(ur2.id), "已入库文件对象应保留");
});

await test("解析服务未配置：磁力被拒、/debrid/add 提示先配置、未登录 401", async () => {
  const r1 = await postFetch("magnet:?xt=urn:btih:SINGLE");
  check(r1.status === 400, "磁力走 /fetch-url 应 400，实际 " + r1.status);
  check(String((await r1.json()).error).includes("解析服务"), "应提示走解析服务");

  const r2 = await postJson("/debrid/add", { link: "magnet:?xt=urn:btih:SINGLE" });
  check(r2.status === 400, "未配置时 /debrid/add 应 400，实际 " + r2.status);
  check(String((await r2.json()).error).includes("还没配置"), "应提示先配置解析服务");

  const r3 = await postJson("/debrid/add", { link: "magnet:?xt=urn:btih:SINGLE" }, { cookie: false });
  check(r3.status === 401, "未登录 /debrid/add 应 401，实际 " + r3.status);
  const r4 = await fetch(base() + "/set-debrid", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "provider=realdebrid&token=x" });
  check(r4.status === 401, "未登录 /set-debrid 应 401，实际 " + r4.status);
});

await test("配置解析服务：错误 Token 不保存，正确 Token 保存且页面不回显", async () => {
  const bad = await fetch(base() + "/set-debrid", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...authed() },
    body: "provider=realdebrid&token=WRONG",
    redirect: "manual",
  });
  check(bad.status === 303 && String(bad.headers.get("location")).includes("debriderr=1"), "错误 Token 应重定向到 debriderr");
  check(!state.config.has("debrid_token"), "错误 Token 不应写入数据库");

  const good = await fetch(base() + "/set-debrid", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...authed() },
    body: "provider=realdebrid&token=RD_TEST_TOKEN",
    redirect: "manual",
  });
  check(good.status === 303 && String(good.headers.get("location")).includes("debridok=1"), "正确 Token 应重定向到 debridok");
  check(state.config.get("debrid_token") === "RD_TEST_TOKEN", "Token 应写入数据库");
  check(state.config.get("debrid_provider") === "realdebrid", "provider 应写入数据库");

  const html = await (await fetch(base() + "/", { headers: authed() })).text();
  check(html.includes("Real-Debrid 已配置"), "首页应显示已配置");
  check(!html.includes("RD_TEST_TOKEN"), "页面不应回显 Token");
  check(html.includes('id="tfiles"') && html.includes("startTorrentFetch"), "首页应有种子文件选择面板");
  checkInlineScripts(html);
  smokeRunHomeScript(html);
});

await test("磁力单文件：添加 → 自动选中 → 轮询下载中/完成 → 转存进桶并入库", async () => {
  const add = await postJson("/debrid/add", { link: "magnet:?xt=urn:btih:SINGLE123" });
  check(add.status === 200, "添加应 200，实际 " + add.status);
  const a = await add.json();
  check(a.kind === "torrent" && a.id, "应返回种子任务");
  check(a.files.length === 1 && a.files[0].name === "single.txt" && a.files[0].size === 11, "文件列表不对: " + JSON.stringify(a.files));
  check(a.selected === "1", "单文件应自动选中，实际 " + a.selected);

  let st: any = a;
  for (let i = 0; i < 5 && st.status !== "ready"; i++) {
    const sr = await fetch(base() + "/debrid/status?id=" + a.id, { headers: authed() });
    check(sr.status === 200, "查询状态应 200");
    st = await sr.json();
    if (st.status !== "ready") await Bun.sleep(20);
  }
  check(st.status === "ready", "轮询后应就绪，实际 " + st.status);

  const before = state.inserted.length;
  const fr = await postJson("/debrid/fetch", { id: a.id, fileId: a.selected });
  check(fr.status === 200, "转存应 200，实际 " + fr.status);
  const events = await readEvents(fr);
  const done = events.at(-1)!;
  check(done.type === "done", "最后应是 done，实际 " + JSON.stringify(done));
  check(done.name === "single.txt" && done.size === 11, "文件名/大小不对: " + JSON.stringify(done));
  check(Buffer.from(state.bucket.get(done.id)!).toString("utf8") === "SINGLE-DATA", "桶里内容不对");
  check(state.inserted.length === before + 1 && state.inserted.at(-1)!.name === "single.txt", "应写入数据库");
});

await test("磁力多文件：返回文件列表待选 → 选 small.txt → 只转存选中的文件", async () => {
  const add = await postJson("/debrid/add", { link: "magnet:?xt=urn:btih:MULTI123" });
  const a = await add.json();
  check(a.kind === "torrent" && a.status === "selecting", "多文件应停在待选状态，实际 " + a.status);
  check(a.files.length === 2 && a.files[0].name === "big.mkv" && a.files[1].name === "small.txt", "文件应按大小排序: " + JSON.stringify(a.files));
  check(a.selected === null, "多文件不应自动选");

  const sel = await postJson("/debrid/select", { id: a.id, fileId: "2" });
  check(sel.status === 200, "选择文件应 200，实际 " + sel.status);

  let st: any = null;
  for (let i = 0; i < 5; i++) {
    st = await (await fetch(base() + "/debrid/status?id=" + a.id, { headers: authed() })).json();
    if (st.status === "ready") break;
    await Bun.sleep(20);
  }
  check(st.status === "ready" && st.selected === "2", "选完后应就绪并记录选中文件: " + JSON.stringify(st));

  const fr = await postJson("/debrid/fetch", { id: a.id, fileId: "2" });
  const done = (await readEvents(fr)).at(-1)!;
  check(done.type === "done" && done.name === "small.txt" && done.size === 5, "应转存 small.txt，实际 " + JSON.stringify(done));
  check(Buffer.from(state.bucket.get(done.id)!).toString("utf8") === "SMALL", "桶里内容不对");
});

await test(".torrent 种子链接：服务器下载种子文件并提交给解析服务", async () => {
  const add = await postJson("/debrid/add", { link: remoteBase + "/test.torrent" });
  check(add.status === 200, "添加种子链接应 200，实际 " + add.status);
  const a = await add.json();
  check(a.kind === "torrent" && a.files.length === 1 && a.files[0].name === "torrent.txt", "应解析出种子里的文件: " + JSON.stringify(a));
  const t = rdTorrents.get(a.id);
  check(t && t.kind === "torrent", "解析服务应收到 addTorrent 请求");
});

await test("死种 / 非种子链接 / 超大文件：给出明确错误", async () => {
  const dead = await postJson("/debrid/add", { link: "magnet:?xt=urn:btih:DEAD123" });
  check(dead.status === 400, "死种应 400，实际 " + dead.status);
  check(String((await dead.json()).error).includes("死种"), "应提示死种");

  const notTorrent = await postJson("/debrid/add", { link: remoteBase + "/hello.txt" });
  check(notTorrent.status === 400, "非 .torrent 链接应 400，实际 " + notTorrent.status);
  check(String((await notTorrent.json()).error).includes("只支持"), "应提示只支持磁力或种子链接");

  const fakeTorrent = await postJson("/debrid/add", { link: remoteBase + "/fake.torrent" });
  check(fakeTorrent.status === 400, "下载到的不是种子应 400，实际 " + fakeTorrent.status);
  const fakeErr = String((await fakeTorrent.json()).error);
  check(fakeErr.includes("不是 .torrent"), "应提示不是种子文件: " + fakeErr);

  // 超大文件：2GB，转存前就应被 1GB 上限拦住
  const add = await postJson("/debrid/add", { link: "magnet:?xt=urn:btih:HUGE123" });
  const a = await add.json();
  check(a.kind === "torrent", "应创建超大种子任务: " + JSON.stringify(a));
  let st: any = a;
  for (let i = 0; i < 5 && st.status !== "ready"; i++) {
    await Bun.sleep(20);
    st = await (await fetch(base() + "/debrid/status?id=" + a.id, { headers: authed() })).json();
  }
  check(st.status === "ready", "应就绪，实际 " + st.status);
  const fr = await postJson("/debrid/fetch", { id: a.id, fileId: "1" });
  check(fr.status === 400, "超大文件应 400，实际 " + fr.status);
  check(String((await fr.json()).error).includes("上限"), "应提示超过上限");
});

await test("网盘链接：解析服务解锁成功用解锁后的直链；不支持的直链回退原链接转存", async () => {
  const unlocked = await postFetch(remoteBase + "/unlock-me");
  check(unlocked.status === 200, "解锁转存应 200");
  const d1 = (await readEvents(unlocked)).at(-1)!;
  check(d1.type === "done" && d1.name === "unlocked.txt" && d1.size === Buffer.byteLength("hello 世界\n"), "应使用解锁后的文件名并成功转存: " + JSON.stringify(d1));
  check(Buffer.from(state.bucket.get(d1.id)!).toString("utf8") === "hello 世界\n", "内容应来自解锁后的地址");

  const fallback = await postFetch(remoteBase + "/hello.txt");
  const d2 = (await readEvents(fallback)).at(-1)!;
  check(d2.type === "done" && d2.name === "greeting.txt", "解析服务不支持时应回退直链转存: " + JSON.stringify(d2));
});

await test("清除解析服务配置：数据库键删除，磁力重新提示未配置", async () => {
  const r = await fetch(base() + "/set-debrid", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...authed() },
    body: "provider=realdebrid&token=&action=clear",
    redirect: "manual",
  });
  check(r.status === 303 && String(r.headers.get("location")).includes("debridok=1"), "清除应重定向成功");
  check(!state.config.has("debrid_token") && !state.config.has("debrid_provider"), "数据库里的键应删除");
  const add = await postJson("/debrid/add", { link: "magnet:?xt=urn:btih:SINGLE123" });
  check(add.status === 400 && String((await add.json()).error).includes("还没配置"), "清除后应提示未配置");
});

app?.stop(true);
remoteServer.stop(true);
bucketServer.stop(true);
rdServer.stop(true);
console.log(`\n结果：${passed} 通过，${failed.length} 失败`);
if (failed.length) console.log("失败项：" + failed.join(" / "));
process.exit(failed.length ? 1 : 0);
