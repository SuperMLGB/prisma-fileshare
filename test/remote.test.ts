// 链接转存核心逻辑测试：起一个本地「远程文件服务器」和一个假的「桶存储」，
// 用 FS_ALLOW_PRIVATE_FETCH=1 放行 127.0.0.1，跑真实的下载 → 流式 PUT → 入库回调。
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import {
  assertUrlAllowed,
  sanitizeFileName,
  resolveRemoteName,
  fetchRemoteToBucket,
  startFetchJob,
  RemoteError,
} from "../src/remote.ts";

const BIG = new Uint8Array(5 * 1024 * 1024);
for (let i = 0; i < BIG.length; i++) BIG[i] = (i * 31 + 7) & 0xff;

const bucket = new Map<string, Uint8Array>();
const bucketMeta = new Map<string, { contentLength: string | null; size: number }>();
let bucketFail = false;
let lastRemoteHeaders: Headers | null = null;

let remoteServer: ReturnType<typeof Bun.serve>;
let bucketServer: ReturnType<typeof Bun.serve>;
let remoteBase = "";
let bucketBase = "";

beforeAll(() => {
  remoteServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 30,
    async fetch(req) {
      lastRemoteHeaders = req.headers;
      const u = new URL(req.url);
      if (u.pathname === "/hello.txt") {
        return new Response("hello 世界\n", {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": 'attachment; filename="greeting.txt"',
          },
        });
      }
      if (u.pathname === "/utf8-name") {
        return new Response("PDFDATA", {
          headers: {
            "content-type": "application/pdf",
            "content-disposition": "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A%202026.pdf",
          },
        });
      }
      if (u.pathname === "/plain-path/My%20Report.csv") {
        return new Response("a,b\n1,2\n", { headers: { "content-type": "application/octet-stream" } });
      }
      if (u.pathname === "/stream") {
        // 不带 content-length 的分块响应
        const stream = new ReadableStream({
          start(c) {
            for (let i = 0; i < 5; i++) c.enqueue(new Uint8Array(1000).fill(i + 1));
            c.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "application/octet-stream" } });
      }
      if (u.pathname === "/redirect") {
        return new Response(null, { status: 302, headers: { location: "/hello.txt" } });
      }
      if (u.pathname === "/redirect-abs") {
        return new Response(null, { status: 301, headers: { location: remoteBase + "/utf8-name" } });
      }
      if (u.pathname === "/redirect-loop") {
        return new Response(null, { status: 302, headers: { location: "/redirect-loop" } });
      }
      if (u.pathname === "/missing") return new Response("nope", { status: 404 });
      if (u.pathname === "/forbidden") return new Response("no", { status: 403 });
      if (u.pathname === "/huge") return new Response(new Uint8Array(2000), { headers: { "content-type": "application/octet-stream" } });
      if (u.pathname === "/huge-stream") {
        const stream = new ReadableStream({
          start(c) {
            for (let i = 0; i < 20; i++) c.enqueue(new Uint8Array(100));
            c.close();
          },
        });
        return new Response(stream);
      }
      if (u.pathname === "/empty") return new Response(new Uint8Array(0), { headers: { "content-type": "text/plain" } });
      if (u.pathname === "/slow") {
        const stream = new ReadableStream({
          async start(c) {
            c.enqueue(new Uint8Array(10));
            await Bun.sleep(4000);
            try { c.enqueue(new Uint8Array(10)); c.close(); } catch {}
          },
        });
        return new Response(stream);
      }
      if (u.pathname === "/slow-start") {
        await Bun.sleep(4000);
        return new Response("late");
      }
      if (u.pathname === "/big.bin") {
        return new Response(BIG, { headers: { "content-type": "application/octet-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  remoteBase = `http://127.0.0.1:${remoteServer.port}`;

  bucketServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 30,
    async fetch(req) {
      const u = new URL(req.url);
      const key = u.pathname.replace(/^\/bucket\//, "");
      if (req.method === "PUT") {
        try {
          const cl = req.headers.get("content-length");
          const bytes = new Uint8Array(await req.arrayBuffer());
          if (bucketFail) return new Response("boom", { status: 500 });
          bucket.set(key, bytes);
          bucketMeta.set(key, { contentLength: cl, size: bytes.byteLength });
          return new Response(null, { status: 200 });
        } catch {
          return new Response("aborted", { status: 400 });
        }
      }
      if (req.method === "DELETE") {
        bucket.delete(key);
        return new Response(null, { status: 204 });
      }
      return new Response("no", { status: 404 });
    },
  });
  bucketBase = `http://127.0.0.1:${bucketServer.port}`;
});

afterAll(() => {
  remoteServer.stop(true);
  bucketServer.stop(true);
});

function putUrlFor(id: string) {
  return `${bucketBase}/bucket/${id}`;
}

async function expectRemoteError(p: Promise<unknown>, part: string) {
  let err: unknown = null;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(RemoteError);
  expect((err as Error).message).toContain(part);
}

async function waitFor(cond: () => boolean, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timeout");
    await Bun.sleep(10);
  }
}

describe("链接校验（防 SSRF）", () => {
  test("放行正常的公网 http/https 链接", async () => {
    expect((await assertUrlAllowed("https://example.com/files/a.zip")).hostname).toBe("example.com");
    expect((await assertUrlAllowed("http://93.184.216.34/a.zip")).hostname).toBe("93.184.216.34");
    expect((await assertUrlAllowed("http://[2606:4700:4700::1111]/a")).hostname).toBe("[2606:4700:4700::1111]");
  });

  test("拒绝非 http/https 和带账号密码的链接", async () => {
    await expectRemoteError(assertUrlAllowed("file:///etc/passwd"), "只支持 http/https");
    await expectRemoteError(assertUrlAllowed("ftp://example.com/a"), "只支持 http/https");
    await expectRemoteError(assertUrlAllowed("javascript:alert(1)"), "只支持 http/https");
    await expectRemoteError(assertUrlAllowed("not a url"), "链接格式不对");
    await expectRemoteError(assertUrlAllowed("https://user:pass@example.com/a"), "账号密码");
  });

  test("拒绝本机/内网地址的各种写法", async () => {
    const bad = [
      "http://localhost:8080/a",
      "http://foo.localhost/a",
      "http://printer.local/a",
      "http://127.0.0.1/a",
      "http://127.1/a",
      "http://0x7f000001/a",
      "http://2130706433/a",
      "http://0.0.0.0/a",
      "http://10.0.0.5/a",
      "http://172.16.0.1/a",
      "http://172.31.255.255/a",
      "http://192.168.1.1/a",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/a",
      "http://[::1]/a",
      "http://[fe80::1]/a",
      "http://[fd00::1]/a",
      "http://[::ffff:127.0.0.1]/a",
      "http://[::ffff:7f00:1]/a",
      "http://[::ffff:192.168.0.1]/a",
    ];
    for (const u of bad) await expectRemoteError(assertUrlAllowed(u), "内网");
  });

  test("allowPrivate=true 时放行（本地调试用）", async () => {
    const u = await assertUrlAllowed("http://127.0.0.1:8080/a", true);
    expect(u.port).toBe("8080");
  });
});

describe("文件名处理", () => {
  test("清理路径分隔符、非法字符和首尾点", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("_.._etc_passwd");
    expect(sanitizeFileName("a/b\\c.txt")).toBe("a_b_c.txt");
    expect(sanitizeFileName('a<b>c:"d"|e?f*g.txt')).toBe("a_b_c__d__e_f_g.txt");
    expect(sanitizeFileName("  .hidden.  ")).toBe("hidden");
    expect(sanitizeFileName("..")).toBe("");
    expect(sanitizeFileName("")).toBe("");
    expect(sanitizeFileName("a\u0000b\nc.txt")).toBe("abc.txt");
  });

  test("超长文件名截断但保留扩展名", () => {
    const s = sanitizeFileName("x".repeat(300) + ".tar.gz");
    expect(s.length).toBeLessThanOrEqual(180);
    expect(s.endsWith(".gz")).toBe(true);
  });

  test("优先级：手动填写 > Content-Disposition > 链接路径 > file-id", () => {
    const h = new Headers({ "content-disposition": "attachment; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf" });
    const u = new URL("https://example.com/a/b/report.bin?x=1");
    expect(resolveRemoteName("id1", u, h, "我的名字.pdf")).toBe("我的名字.pdf");
    expect(resolveRemoteName("id1", u, h, "")).toBe("报告.pdf");
    expect(resolveRemoteName("id1", u, new Headers(), "")).toBe("report.bin");
    expect(resolveRemoteName("id1", new URL("https://example.com/"), new Headers(), "")).toBe("file-id1");
    expect(resolveRemoteName("id1", u, new Headers(), "../evil")).toBe("_evil");
  });

  test("解析普通 filename= 和 latin1 误读的 UTF-8 文件名", () => {
    expect(resolveRemoteName("id", new URL("https://e.com/"), new Headers({ "content-disposition": 'attachment; filename="a b.txt"' }))).toBe("a b.txt");
    const utf8AsLatin1 = Buffer.from("中文.zip", "utf8").toString("latin1");
    const got = resolveRemoteName("id", new URL("https://e.com/"), new Headers({ "content-disposition": `attachment; filename="${utf8AsLatin1}"` }));
    expect(got).toBe("中文.zip");
  });
});

describe("fetchRemoteToBucket", () => {
  test("基本转存：Content-Disposition 文件名 + 字节一致 + 带 content-length", async () => {
    const id = "t1";
    const res = await fetchRemoteToBucket({ url: remoteBase + "/hello.txt", id, putUrl: putUrlFor(id), maxSize: 1024 * 1024, allowPrivate: true });
    expect(res.name).toBe("greeting.txt");
    expect(res.mime).toBe("text/plain");
    expect(res.size).toBe(Buffer.byteLength("hello 世界\n"));
    expect(Buffer.from(bucket.get(id)!).toString("utf8")).toBe("hello 世界\n");
    expect(bucketMeta.get(id)!.contentLength).toBe(String(res.size));
    // 请求远程时带 accept-encoding: identity，避免压缩导致大小对不上
    expect(lastRemoteHeaders?.get("accept-encoding")).toBe("identity");
  });

  test("手动指定文件名优先", async () => {
    const id = "t2";
    const res = await fetchRemoteToBucket({ url: remoteBase + "/hello.txt", name: "自定义.txt", id, putUrl: putUrlFor(id), maxSize: 1024, allowPrivate: true });
    expect(res.name).toBe("自定义.txt");
  });

  test("RFC 5987 中文文件名", async () => {
    const id = "t3";
    const res = await fetchRemoteToBucket({ url: remoteBase + "/utf8-name", id, putUrl: putUrlFor(id), maxSize: 1024, allowPrivate: true });
    expect(res.name).toBe("报告 2026.pdf");
    expect(res.mime).toBe("application/pdf");
  });

  test("从链接路径取文件名，按扩展名修正 MIME", async () => {
    const id = "t4";
    const res = await fetchRemoteToBucket({ url: remoteBase + "/plain-path/My%20Report.csv", id, putUrl: putUrlFor(id), maxSize: 1024, allowPrivate: true });
    expect(res.name).toBe("My Report.csv");
    expect(res.mime).toBe("text/csv; charset=utf-8");
  });

  test("没有 content-length 的分块响应也能流式转存", async () => {
    const id = "t5";
    const res = await fetchRemoteToBucket({ url: remoteBase + "/stream", id, putUrl: putUrlFor(id), maxSize: 1024 * 100, allowPrivate: true });
    expect(res.name).toBe("stream");
    expect(res.size).toBe(5000);
    expect(bucket.get(id)!.byteLength).toBe(5000);
    expect(bucketMeta.get(id)!.contentLength).toBeNull();
  });

  test("跟随 302 跳转，并按最终地址取文件名", async () => {
    const id = "t6";
    const res = await fetchRemoteToBucket({ url: remoteBase + "/redirect", id, putUrl: putUrlFor(id), maxSize: 1024, allowPrivate: true });
    expect(res.name).toBe("greeting.txt");
    const id2 = "t6b";
    const res2 = await fetchRemoteToBucket({ url: remoteBase + "/redirect-abs", id: id2, putUrl: putUrlFor(id2), maxSize: 1024, allowPrivate: true });
    expect(res2.name).toBe("报告 2026.pdf");
  });

  test("跳转死循环会被拦下", async () => {
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/redirect-loop", id: "t7", putUrl: putUrlFor("t7"), maxSize: 1024, allowPrivate: true }),
      "跳转次数太多",
    );
  });

  test("远程 404 / 403 给出明确提示", async () => {
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/missing", id: "t8", putUrl: putUrlFor("t8"), maxSize: 1024, allowPrivate: true }),
      "404",
    );
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/forbidden", id: "t8b", putUrl: putUrlFor("t8b"), maxSize: 1024, allowPrivate: true }),
      "403",
    );
  });

  test("超过大小上限：已知 content-length 和未知长度都能拦住", async () => {
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/huge", id: "t9", putUrl: putUrlFor("t9"), maxSize: 1000, allowPrivate: true }),
      "文件太大",
    );
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/huge-stream", id: "t9b", putUrl: putUrlFor("t9b"), maxSize: 1000, allowPrivate: true }),
      "文件太大",
    );
  });

  test("空文件报错", async () => {
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/empty", id: "t10", putUrl: putUrlFor("t10"), maxSize: 1024, allowPrivate: true }),
      "0 字节",
    );
  });

  test("远程卡住会超时（连不上 / 传到一半停住）", async () => {
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/slow-start", id: "t11", putUrl: putUrlFor("t11"), maxSize: 1024, allowPrivate: true, idleTimeoutMs: 300 }),
      "超时",
    );
    await expectRemoteError(
      fetchRemoteToBucket({ url: remoteBase + "/slow", id: "t11b", putUrl: putUrlFor("t11b"), maxSize: 1024, allowPrivate: true, idleTimeoutMs: 300 }),
      "超时",
    );
  });

  test("写入桶失败时报错", async () => {
    bucketFail = true;
    try {
      await expectRemoteError(
        fetchRemoteToBucket({ url: remoteBase + "/hello.txt", id: "t12", putUrl: putUrlFor("t12"), maxSize: 1024, allowPrivate: true }),
        "写入网盘失败",
      );
    } finally {
      bucketFail = false;
    }
  });

  test("大文件（5MB）进度回调正常、字节完全一致", async () => {
    const id = "t13";
    const events: string[] = [];
    let lastLoaded = 0;
    let total = 0;
    const res = await fetchRemoteToBucket({
      url: remoteBase + "/big.bin",
      id,
      putUrl: putUrlFor(id),
      maxSize: 10 * 1024 * 1024,
      allowPrivate: true,
      onEvent: (e) => {
        events.push(e.type);
        if (e.type === "start") total = e.total;
        else lastLoaded = e.loaded;
      },
    });
    expect(res.size).toBe(BIG.byteLength);
    expect(total).toBe(BIG.byteLength);
    expect(events[0]).toBe("start");
    expect(events).toContain("progress");
    expect(lastLoaded).toBe(BIG.byteLength);
    const stored = bucket.get(id)!;
    expect(stored.byteLength).toBe(BIG.byteLength);
    // 逐字节比对
    let same = true;
    for (let i = 0; i < BIG.length; i++) if (stored[i] !== BIG[i]) { same = false; break; }
    expect(same).toBe(true);
  });

  test("中途取消（AbortSignal）报「已取消」", async () => {
    const ac = new AbortController();
    const p = fetchRemoteToBucket({
      url: remoteBase + "/big.bin",
      id: "t14",
      putUrl: putUrlFor("t14"),
      maxSize: 10 * 1024 * 1024,
      allowPrivate: true,
      signal: ac.signal,
      onEvent: (e) => { if (e.type === "progress") ac.abort(); },
    });
    await expectRemoteError(p, "已取消");
  });
});

describe("startFetchJob（NDJSON 事件流 + 入库/清理）", () => {
  type JobEvent = { type: string; [k: string]: unknown };
  async function collect(stream: ReadableStream<Uint8Array>): Promise<JobEvent[]> {
    const text = await new Response(stream).text();
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  function deps(over: Partial<Parameters<typeof startFetchJob>[0]> = {}) {
    const saved: unknown[] = [];
    const removed: string[] = [];
    const logs: unknown[] = [];
    let doneCount = 0;
    const d = {
      url: remoteBase + "/hello.txt",
      id: "j1",
      putUrl: putUrlFor("j1"),
      maxSize: 1024 * 1024,
      allowPrivate: true,
      exists: async () => true,
      save: async (f: unknown) => { saved.push(f); },
      remove: async () => { removed.push("x"); },
      onDone: () => { doneCount++; },
      onLog: (e: unknown) => { logs.push(e); },
      ...over,
    };
    return { d, saved, removed, logs, getDone: () => doneCount };
  }

  test("成功：start → progress → done，保存记录并回调 onDone", async () => {
    const t = deps();
    const events = await collect(startFetchJob(t.d));
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("start");
    expect(types).toContain("done");
    expect(types).not.toContain("error");
    const done = events.find((e) => e.type === "done")!;
    expect(done.id).toBe("j1");
    expect(done.name).toBe("greeting.txt");
    expect(done.url).toBe("/f/j1");
    expect(t.saved.length).toBe(1);
    expect(t.saved[0]).toMatchObject({ id: "j1", name: "greeting.txt", mime: "text/plain", size: Buffer.byteLength("hello 世界\n") });
    expect(t.removed.length).toBe(0);
    expect(t.getDone()).toBe(1);
    expect(bucket.get("j1")!.byteLength).toBe(Buffer.byteLength("hello 世界\n"));
  });

  test("桶里没找到文件：报错并清理", async () => {
    const t = deps({ id: "j2", putUrl: putUrlFor("j2"), exists: async () => false });
    const events = await collect(startFetchJob(t.d));
    expect(events.at(-1)).toMatchObject({ type: "error", error: "文件保存失败，请重试" });
    expect(t.saved.length).toBe(0);
    expect(t.removed.length).toBe(1);
    expect(t.getDone()).toBe(1);
  });

  test("入库失败：报通用错误、清理文件、记录日志", async () => {
    const t = deps({
      id: "j3",
      putUrl: putUrlFor("j3"),
      save: async () => { throw new Error("db down"); },
    });
    const events = await collect(startFetchJob(t.d));
    expect(events.at(-1)).toMatchObject({ type: "error", error: "转存失败，请稍后重试" });
    expect(t.removed.length).toBe(1);
    expect(t.logs.length).toBe(1);
    expect(t.getDone()).toBe(1);
  });

  test("远程 404：报错并清理", async () => {
    const t = deps({ id: "j4", putUrl: putUrlFor("j4"), url: remoteBase + "/missing" });
    const events = await collect(startFetchJob(t.d));
    const last = events.at(-1)!;
    expect(last.type).toBe("error");
    expect(String(last.error)).toContain("404");
    expect(t.removed.length).toBe(1);
    expect(t.getDone()).toBe(1);
  });

  test("浏览器断开（cancel）：任务中止、清理半截文件、计数归零", async () => {
    const t = deps({ id: "j5", putUrl: putUrlFor("j5"), url: remoteBase + "/big.bin", maxSize: 10 * 1024 * 1024 });
    const stream = startFetchJob(t.d);
    const reader = stream.getReader();
    // 读到第一条事件（start）后就断开
    await reader.read();
    await reader.cancel();
    await waitFor(() => t.getDone() === 1 && t.removed.length === 1);
    expect(t.saved.length).toBe(0);
    expect(t.getDone()).toBe(1);
  });
});
