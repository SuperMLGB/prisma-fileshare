// 解析服务适配层单测：用假的 fetch 模拟 Real-Debrid / AllDebrid 的接口响应
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { DebridError, createDebridClient, isCnPanHost, isMagnetLink } from "../src/debrid.ts";

process.env.FS_RD_BASE = "https://rd.test/rest/1.0";
process.env.FS_AD_BASE = "https://ad.test/v4";

type Handler = (req: { url: URL; method: string; headers: Headers; body: any }) => Response | Promise<Response>;
const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; });
let handler: Handler = () => new Response("not mocked", { status: 500 });
const calls: { method: string; url: string; auth: string | null; body: any }[] = [];

globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers ?? {});
  let body: any = init.body;
  if (typeof body === "string") {
    const ct = headers.get("content-type") ?? "";
    if (ct.includes("application/x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(body));
    else {
      try { body = JSON.parse(body); } catch {}
    }
  } else if (body instanceof URLSearchParams) body = Object.fromEntries(body);
  calls.push({ method, url: url.href, auth: headers.get("authorization"), body });
  return handler({ url, method, headers, body });
}) as typeof fetch;

afterEach(() => {
  calls.length = 0;
  handler = () => new Response("not mocked", { status: 500 });
});

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

describe("工具函数", () => {
  test("磁力链接识别", () => {
    expect(isMagnetLink("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=test")).toBe(true);
    expect(isMagnetLink("MAGNET:?xt=urn:btmh:1220abcd")).toBe(true);
    expect(isMagnetLink("https://example.com/a.torrent")).toBe(false);
    expect(isMagnetLink("magnet:?dn=no-hash")).toBe(false);
  });
  test("国内网盘域名识别", () => {
    expect(isCnPanHost("pan.baidu.com")).toBe(true);
    expect(isCnPanHost("yun.baidu.com")).toBe(true);
    expect(isCnPanHost("pan.quark.cn")).toBe(true);
    expect(isCnPanHost("www.alipan.com")).toBe(true);
    expect(isCnPanHost("example.com")).toBe(false);
    expect(isCnPanHost("notbaidu.com")).toBe(false);
  });
});

describe("Real-Debrid", () => {
  const client = createDebridClient("realdebrid", "RD_TOKEN");

  test("Token 校验：有效返回用户名，无效报 auth 错误", async () => {
    handler = ({ url, headers }) => {
      expect(url.pathname).toBe("/rest/1.0/user");
      expect(headers.get("authorization")).toBe("Bearer RD_TOKEN");
      return json({ username: "tester", type: "premium", premium: 123 });
    };
    const u = await client.getUser();
    expect(u.username).toBe("tester");
    expect(u.premium).toBe(true);

    handler = () => json({ error: "bad_token", error_code: 8 }, 401);
    await expect(client.getUser()).rejects.toMatchObject({ kind: "auth" });
  });

  test("添加磁力 → 等文件列表 → 选文件 → 下载中 → 完成 → 解锁下载链接", async () => {
    let selected = false;
    let infoCalls = 0;
    handler = ({ url, method, body }) => {
      const p = url.pathname.replace("/rest/1.0", "");
      if (method === "POST" && p === "/torrents/addMagnet") {
        expect(body.magnet).toContain("magnet:?xt=urn:btih:");
        return json({ id: "T1", uri: "https://rd.test/torrents/T1" }, 201);
      }
      if (method === "GET" && p === "/torrents/info/T1") {
        infoCalls++;
        if (!selected) {
          return json({
            id: "T1",
            filename: "Big Pack",
            status: "waiting_files_selection",
            progress: 0,
            files: [
              { id: 1, path: "/movie.mkv", bytes: 1000, selected: 0 },
              { id: 2, path: "/readme.txt", bytes: 10, selected: 0 },
            ],
            links: [],
          });
        }
        if (infoCalls === 2) return json({ id: "T1", filename: "movie.mkv", status: "downloading", progress: 42, files: [{ id: 1, path: "/movie.mkv", bytes: 1000, selected: 1 }], links: [] });
        return json({ id: "T1", filename: "movie.mkv", status: "downloaded", progress: 100, files: [{ id: 1, path: "/movie.mkv", bytes: 1000, selected: 1 }], links: ["https://hoster.example/abc"] });
      }
      if (method === "POST" && p === "/torrents/selectFiles/T1") {
        expect(body.files).toBe("1");
        selected = true;
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && p === "/unrestrict/link") {
        expect(body.link).toBe("https://hoster.example/abc");
        return json({ id: "u1", filename: "movie.mkv", filesize: 1000, download: "https://dl.example/file.mkv", link: body.link });
      }
      return new Response("unexpected " + method + " " + p, { status: 500 });
    };

    const id = await client.addMagnet("magnet:?xt=urn:btih:abcdef");
    expect(id).toBe("T1");
    let info = await client.getTorrent("T1");
    expect(info.status).toBe("selecting");
    expect(info.files.map((f) => f.name)).toEqual(["movie.mkv", "readme.txt"]); // 按大小排
    expect(info.selectedIds).toEqual([]);

    await client.selectFiles("T1", ["1"]);
    info = await client.getTorrent("T1");
    expect(info.status).toBe("downloading");
    expect(info.progress).toBe(42);
    expect(info.selectedIds).toEqual(["1"]);

    info = await client.getTorrent("T1");
    expect(info.status).toBe("ready");
    expect(info.progress).toBe(100);

    const dl = await client.getDownloadLink("T1", "1");
    expect(dl).toEqual({ url: "https://dl.example/file.mkv", name: "movie.mkv", size: 1000 });
  });

  test("种子状态映射：磁力转换 / 死种 / 病毒", async () => {
    let status = "magnet_conversion";
    handler = () => json({ id: "T2", filename: "x", status, progress: 0, files: [] });
    expect((await client.getTorrent("T2")).status).toBe("converting");
    status = "dead";
    let info = await client.getTorrent("T2");
    expect(info.status).toBe("error");
    expect(info.error).toContain("死种");
    status = "virus";
    info = await client.getTorrent("T2");
    expect(info.status).toBe("error");
    expect(info.error).toContain("病毒");
  });

  test("上传 .torrent 文件：PUT 原始字节", async () => {
    handler = ({ url, method, headers, body }) => {
      expect(method).toBe("PUT");
      expect(url.pathname).toBe("/rest/1.0/torrents/addTorrent");
      expect(headers.get("content-type")).toBe("application/x-bittorrent");
      expect(body).toBeInstanceOf(Uint8Array);
      return json({ id: "T3", uri: "https://rd.test/torrents/T3" }, 201);
    };
    const id = await client.addTorrent(new Uint8Array([0x64, 0x38]), "a.torrent");
    expect(id).toBe("T3");
  });

  test("网盘解锁：不支持的网盘 / 流量用完 / 文件过大等错误分类", async () => {
    handler = () => json({ error: "unsupported_hoster", error_code: 16 }, 400);
    await expect(client.unrestrict("https://mega.nz/file/x")).rejects.toMatchObject({ kind: "unsupported" });
    handler = () => json({ error: "traffic_exhausted", error_code: 23 }, 400);
    await expect(client.unrestrict("https://x")).rejects.toMatchObject({ kind: "limit" });
    handler = () => json({ error: "unavailable_file", error_code: 24 }, 400);
    await expect(client.unrestrict("https://x")).rejects.toMatchObject({ kind: "other" });
    handler = () => json({ filename: "a.zip", filesize: 123, download: "https://dl.example/a.zip" });
    const un = await client.unrestrict("https://hoster.example/a");
    expect(un).toEqual({ url: "https://dl.example/a.zip", name: "a.zip", size: 123 });
  });

  test("网络超时转换成友好错误", async () => {
    handler = () => {
      const e = new Error("timeout");
      e.name = "TimeoutError";
      throw e;
    };
    try {
      await client.getUser();
      throw new Error("should fail");
    } catch (e) {
      expect(e).toBeInstanceOf(DebridError);
      expect((e as DebridError).message).toContain("超时");
    }
  });
});

describe("AllDebrid", () => {
  const client = createDebridClient("alldebrid", "AD_TOKEN");

  test("添加磁力 → 下载中 → 就绪（links）→ 解锁指定文件", async () => {
    let phase = 0;
    handler = ({ url, method, body }) => {
      expect(url.searchParams.get("agent")).toBe("prisma-fileshare");
      if (method === "POST" && url.pathname === "/v4/magnet/upload") {
        expect(body["magnets[]"]).toContain("magnet:?xt=urn:btih:");
        return json({ status: "success", data: { magnets: [{ id: "M1", name: "Pack" }] } });
      }
      if (method === "GET" && url.pathname === "/v4/magnet/status") {
        expect(url.searchParams.get("id")).toBe("M1");
        phase++;
        if (phase === 1) return json({ status: "success", data: { magnets: { id: "M1", filename: "Pack", size: 1000, status: "Downloading", downloaded: 500 } } });
        return json({
          status: "success",
          data: {
            magnets: {
              id: "M1",
              filename: "Pack",
              size: 1000,
              status: "Ready",
              links: [
                { link: "https://hoster.example/a", filename: "a.mkv", size: 900 },
                { link: "https://hoster.example/b", filename: "b.txt", size: 100 },
              ],
            },
          },
        });
      }
      if (method === "GET" && url.pathname === "/v4/link/unlock") {
        const link = url.searchParams.get("link");
        return json({ status: "success", data: { link: "https://dl.example/" + (link?.endsWith("/a") ? "a.mkv" : "b.txt"), filename: link?.endsWith("/a") ? "a.mkv" : "b.txt", size: link?.endsWith("/a") ? 900 : 100 } });
      }
      return new Response("unexpected " + method + " " + url.pathname, { status: 500 });
    };

    expect(await client.addMagnet("magnet:?xt=urn:btih:1234")).toBe("M1");
    let info = await client.getTorrent("M1");
    expect(info.status).toBe("downloading");
    expect(info.progress).toBe(50);
    info = await client.getTorrent("M1");
    expect(info.status).toBe("ready");
    expect(info.files.map((f) => f.name)).toEqual(["a.mkv", "b.txt"]);
    // 文件 id 是原始 links 下标：a.mkv=0，b.txt=1
    const dl = await client.getDownloadLink("M1", info.files[0]!.id);
    expect(dl).toEqual({ url: "https://dl.example/a.mkv", name: "a.mkv", size: 900 });
    const dl2 = await client.getDownloadLink("M1", info.files[1]!.id);
    expect(dl2).toEqual({ url: "https://dl.example/b.txt", name: "b.txt", size: 100 });
  });

  test("Token 无效 / 不支持的链接", async () => {
    handler = () => json({ status: "error", error: { code: "AUTH_BAD_APIKEY", message: "bad key" } }, 401);
    await expect(client.getUser()).rejects.toMatchObject({ kind: "auth" });
    handler = () => json({ status: "error", error: { code: "LINK_HOST_NOT_SUPPORTED", message: "not supported" } }, 200);
    await expect(client.unrestrict("https://pan.baidu.com/s/x")).rejects.toMatchObject({ kind: "unsupported" });
  });

  test("上传 .torrent 文件走 multipart 表单", async () => {
    handler = ({ url, method, body }) => {
      expect(method).toBe("POST");
      expect(url.pathname).toBe("/v4/magnet/upload/file");
      expect(body).toBeInstanceOf(FormData);
      expect((body as FormData).get("files[]")).toBeTruthy();
      return json({ status: "success", data: { files: [{ id: "F1" }] } });
    };
    expect(await client.addTorrent(new Uint8Array([0x64]), "a.torrent")).toBe("F1");
  });

  test("getUser 解析会员信息", async () => {
    handler = () => json({ status: "success", data: { user: { username: "aduser", isPremium: true } } });
    expect(await client.getUser()).toEqual({ username: "aduser", premium: true });
  });
});
