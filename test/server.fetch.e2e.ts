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
    return new Response("nope", { status: 404 });
  },
});
const remoteBase = `http://127.0.0.1:${remoteServer.port}`;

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

app?.stop(true);
remoteServer.stop(true);
bucketServer.stop(true);
console.log(`\n结果：${passed} 通过，${failed.length} 失败`);
if (failed.length) console.log("失败项：" + failed.join(" / "));
process.exit(failed.length ? 1 : 0);
