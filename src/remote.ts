// 链接转存：服务器替你把远程链接的文件流式拉下来，直接写进桶存储。
// 不经过浏览器（别的网站不允许跨域读文件），也不落内存（边下边传，大文件不撑爆实例）。
import { lookup } from "node:dns/promises";
import { mimeFor } from "./preview.ts";

// 只拦截明显的内网/本机地址，防止有人拿站点当跳板探测内网。
// 本地调试或确实要转存局域网文件时，设环境变量 FS_ALLOW_PRIVATE_FETCH=1 放行。
export const ALLOW_PRIVATE_FETCH = process.env.FS_ALLOW_PRIVATE_FETCH === "1";

export class RemoteError extends Error {}

export type RemoteEvent =
  | { type: "start"; name: string; total: number }
  | { type: "progress"; loaded: number; total: number }
  | { type: "done"; id: string; name: string; size: number; url: string }
  | { type: "error"; error: string };

export type RemoteResult = { name: string; mime: string; size: number };

function fmt(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

// ---------- 链接校验（防 SSRF） ----------

function ipv4Private(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = p as [number, number, number, number];
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    a === 127 || // 127.0.0.0/8 本机
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 运营商内网
    (a === 169 && b === 254) || // 169.254.0.0/16 云元数据/链路本地
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) || // 192.168.0.0/16
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24、192.0.2.0/24
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24
    a >= 224 // 组播/保留
  );
}

function ipv6Private(ip: string): boolean {
  const s = ip.toLowerCase();
  // IPv4 映射地址：::ffff:127.0.0.1 或 ::ffff:7f00:1（URL 会把后者规范化成这种十六进制写法）
  const mappedDotted = s.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mappedDotted) return ipv4Private(mappedDotted[1]!);
  const mappedHex = s.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return ipv4Private(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (s === "::" || s === "::1") return true;
  const first = s.split(":")[0] ?? "";
  const head = parseInt(first || "0", 16);
  if (Number.isNaN(head)) return false;
  return (
    (head & 0xfe00) === 0xfc00 || // fc00::/7 唯一本地地址
    (head & 0xffc0) === 0xfe80 || // fe80::/10 链路本地
    (head & 0xff00) === 0xff00 // ff00::/8 组播
  );
}

function isPrivateIp(ip: string): boolean {
  const s = ip.replace(/^\[|\]$/g, "");
  return s.includes(":") ? ipv6Private(s) : ipv4Private(s);
}

// 校验链接能不能转存：只允许 http/https，默认禁止内网/本机地址
export async function assertUrlAllowed(raw: string, allowPrivate = false): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new RemoteError("链接格式不对，要完整的 http:// 或 https:// 地址");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new RemoteError("只支持 http/https 链接");
  if (u.username || u.password) throw new RemoteError("链接里不要带账号密码");
  if (allowPrivate) return u;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new RemoteError("链接缺少域名");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new RemoteError("不能转存内网地址");
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    if (ipv4Private(host)) throw new RemoteError("不能转存内网地址");
    return u;
  }
  if (host.includes(":")) {
    if (ipv6Private(host)) throw new RemoteError("不能转存内网地址");
    return u;
  }
  // 域名：解析一次，所有结果都必须是公网地址
  let addrs: { address: string }[] = [];
  try {
    addrs = (await lookup(host, { all: true, verbatim: true })) as { address: string }[];
  } catch {
    throw new RemoteError("域名解析失败：" + host);
  }
  if (addrs.length === 0) throw new RemoteError("域名解析失败：" + host);
  if (addrs.some((a) => isPrivateIp(a.address))) throw new RemoteError("不能转存内网地址");
  return u;
}

// ---------- 文件名解析 ----------

export function sanitizeFileName(raw: string): string {
  let s = (raw ?? "").replace(/[\x00-\x1f\x7f]/g, "");
  s = s.replace(/[\\/<>:"|?*]/g, "_");
  s = s.trim().replace(/^\.+/, "").replace(/\.+$/, "").trim();
  if (s.length > 180) {
    const dot = s.lastIndexOf(".");
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : "";
    s = s.slice(0, 180 - ext.length) + ext;
  }
  return s;
}

function decodeMaybeLatin1(v: string): string {
  // 有些服务器把 UTF-8 文件名按 latin1 塞进 filename=，这里尝试还原
  if (/[\u0080-\u00ff]/.test(v) && !/[^\u0000-\u00ff]/.test(v)) {
    try {
      const bytes = Uint8Array.from(v, (c) => c.charCodeAt(0));
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return v;
    }
  }
  return v;
}

function nameFromDisposition(cd: string | null): string {
  if (!cd) return "";
  // filename*=UTF-8''%E4%B8%AD%E6%96%87.zip 优先
  const star = cd.match(/filename\*\s*=\s*([^;]+)/i)?.[1]?.trim().replace(/^"|"$/g, "");
  if (star) {
    const m = star.match(/^([^']*)'[^']*'(.*)$/);
    const enc = (m?.[1] || "utf-8").toLowerCase();
    const val = m ? m[2]! : star;
    try {
      return enc === "iso-8859-1" ? decodeMaybeLatin1(decodeURIComponent(val)) : decodeURIComponent(val);
    } catch {
      return val;
    }
  }
  const plain = cd.match(/filename\s*=\s*("([^"]*)"|[^;]+)/i);
  if (plain) {
    const v = (plain[2] ?? plain[1] ?? "").trim();
    return decodeMaybeLatin1(v);
  }
  return "";
}

function nameFromUrl(u: URL): string {
  const seg = u.pathname.split("/").filter(Boolean).pop() ?? "";
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

// 文件名优先级：手动填的 > 响应头 Content-Disposition > 链接路径最后一段 > file-<id>
export function resolveRemoteName(id: string, url: URL, headers: Headers, userSupplied?: string): string {
  const candidates = [
    userSupplied ?? "",
    nameFromDisposition(headers.get("content-disposition")),
    nameFromUrl(url),
    `file-${id}`,
  ];
  for (const c of candidates) {
    const s = sanitizeFileName(c);
    if (s) return s;
  }
  return `file-${id}`;
}

// ---------- 下载并写入桶 ----------

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const IDLE_TIMEOUT_MS = 60_000;

type ProgressEvent = { type: "start"; name: string; total: number } | { type: "progress"; loaded: number; total: number };

export async function fetchRemoteToBucket(opts: {
  url: string;
  name?: string;
  id: string;
  putUrl: string; // 桶的预签名 PUT 地址
  maxSize: number;
  allowPrivate?: boolean;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
  onEvent?: (e: ProgressEvent) => void;
}): Promise<RemoteResult> {
  const { id, maxSize, allowPrivate = false, onEvent } = opts;
  const ac = new AbortController();
  let abortReason: string | null = null;
  const abortWith = (reason: string) => {
    if (!abortReason) abortReason = reason;
    ac.abort();
  };
  const onOuterAbort = () => abortWith("已取消");
  if (opts.signal) {
    if (opts.signal.aborted) abortWith("已取消");
    else opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  let lastData = Date.now();
  const idleMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const idleTimer = setInterval(() => {
    if (Date.now() - lastData > idleMs) abortWith("远程服务器太久没有响应，转存超时");
  }, Math.min(5000, Math.max(50, Math.floor(idleMs / 4))));

  try {
    // 1. 校验链接 + 手动跟随跳转（每一跳都重新做内网检查，防止公网链接 302 到内网）
    let current = await assertUrlAllowed(opts.url, allowPrivate);
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(current, {
        redirect: "manual",
        signal: ac.signal,
        headers: {
          // 有些站点（网盘直链）会挑 UA，带个常见的
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          accept: "*/*",
          // 不让远程压缩，保证 content-length 和实际字节数对得上
          "accept-encoding": "identity",
        },
      });
      lastData = Date.now();
      if (REDIRECT_STATUS.has(res.status)) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc) throw new RemoteError(`远程服务器返回 ${res.status} 但没有给出跳转地址`);
        if (hop === MAX_REDIRECTS) throw new RemoteError("跳转次数太多，转存失败");
        let next: URL;
        try {
          next = new URL(loc, current);
        } catch {
          throw new RemoteError("远程跳转地址不对");
        }
        current = await assertUrlAllowed(next.href, allowPrivate);
        continue;
      }
      break;
    }
    if (!res) throw new RemoteError("远程没有响应");
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const extra = res.status === 404 ? "（链接失效或文件不存在）" : res.status === 403 ? "（没有权限或被防盗链拦截）" : "";
      throw new RemoteError(`远程服务器返回 ${res.status}${extra}`);
    }
    if (!res.body) throw new RemoteError("远程返回了空内容");

    // 2. 文件名和类型
    const name = resolveRemoteName(id, current, res.headers, opts.name);
    const remoteType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim();
    const mime = mimeFor(name, remoteType);

    // 3. 大小预检（远程压缩过的 content-length 是压缩后的大小，不可信，只靠边下边数）
    const encoding = (res.headers.get("content-encoding") ?? "").trim().toLowerCase();
    const rawLen = Number(res.headers.get("content-length") ?? 0);
    const declared = Number.isFinite(rawLen) && rawLen > 0 && (!encoding || encoding === "identity") ? rawLen : 0;
    if (declared > maxSize) {
      await res.body.cancel().catch(() => {});
      throw new RemoteError(`文件太大了，单个文件上限 ${fmt(maxSize)}（远程文件 ${fmt(declared)}）`);
    }
    onEvent?.({ type: "start", name, total: declared });

    // 4. 边下边传：手动从远程流逐块读 → 计数/限流 → 喂给 PUT 到桶。
    // 不用 pipeThrough(TransformStream)：Bun 1.3 在流式 PUT 出错/中止时
    // 会从内部流里抛出 TypeError: null is not an object，手动拉取没有这个问题。
    const reader = res.body.getReader();
    let size = 0;
    let lastReport = 0;
    let limitMsg: string | null = null;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const fail = (err: unknown) => {
          try {
            controller.error(err);
          } catch {}
        };
        try {
          const { value, done } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          lastData = Date.now();
          size += value.byteLength;
          if (size > maxSize) {
            limitMsg = `文件太大了，单个文件上限 ${fmt(maxSize)}`;
            // 不在这里同步 abort 请求：Bun 1.3 在流回调里同步中止流式 PUT 会留下隐患，
            // 让下面的 controller.error 把 PUT 请求带崩即可，外层会按 limitMsg 报错。
            fail(new RemoteError(limitMsg));
            reader.cancel().catch(() => {});
            return;
          }
          const now = Date.now();
          if (now - lastReport >= 200) {
            lastReport = now;
            onEvent?.({ type: "progress", loaded: size, total: declared });
          }
          controller.enqueue(value);
        } catch (e) {
          // 取消/超时走原始错误，外层会换成对应提示；远程断流给个明确说法
          fail(abortReason ? e : new RemoteError("远程连接中断，下载没完成"));
          reader.cancel().catch(() => {});
        }
      },
      cancel() {
        reader.cancel().catch(() => {});
      },
    });
    let putRes: Response;
    try {
      putRes = await fetch(opts.putUrl, {
        method: "PUT",
        body,
        headers: declared > 0 ? { "content-length": String(declared) } : undefined,
        // @ts-ignore 流式请求体需要 duplex
        duplex: "half",
        signal: ac.signal,
      });
    } catch (e) {
      reader.cancel().catch(() => {});
      if (limitMsg) throw new RemoteError(limitMsg);
      throw e;
    }
    if (!putRes.ok) {
      await putRes.body?.cancel().catch(() => {});
      reader.cancel().catch(() => {});
      if (limitMsg) throw new RemoteError(limitMsg);
      throw new RemoteError(`写入网盘失败（存储返回 ${putRes.status}）`);
    }
    if (limitMsg) throw new RemoteError(limitMsg);
    if (size === 0) throw new RemoteError("远程文件是空的（0 字节），没有转存");
    onEvent?.({ type: "progress", loaded: size, total: declared });
    return { name, mime, size };
  } catch (e) {
    if (abortReason && !(e instanceof RemoteError)) throw new RemoteError(abortReason);
    throw e;
  } finally {
    clearInterval(idleTimer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}

// ---------- 一次完整的转存任务（NDJSON 进度流 + 入库/失败清理） ----------

export type FetchJobDeps = {
  url: string;
  name?: string;
  id: string;
  putUrl: string;
  maxSize: number;
  allowPrivate?: boolean;
  idleTimeoutMs?: number;
  exists: () => Promise<boolean>;
  save: (f: { id: string; name: string; mime: string; size: number }) => Promise<void>;
  remove: () => Promise<void>;
  onDone?: () => void;
  onLog?: (err: unknown) => void;
};

// 返回一串 NDJSON 事件：start / progress / done / error。
// 响应头立刻发出去，之后靠这条流持续推进度，绕开平台「60 秒内必须开始返回」的限制。
export function startFetchJob(deps: FetchJobDeps): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const abort = new AbortController();
  let closed = false;
  let active = false;
  const finish = () => {
    if (active) {
      active = false;
      deps.onDone?.();
    }
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      active = true;
      const send = (e: RemoteEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
        } catch {}
      };
      (async () => {
        try {
          const r = await fetchRemoteToBucket({
            url: deps.url,
            name: deps.name,
            id: deps.id,
            putUrl: deps.putUrl,
            maxSize: deps.maxSize,
            allowPrivate: deps.allowPrivate,
            idleTimeoutMs: deps.idleTimeoutMs,
            signal: abort.signal,
            onEvent: send,
          });
          if (!(await deps.exists())) throw new RemoteError("文件保存失败，请重试");
          await deps.save({ id: deps.id, name: r.name, mime: r.mime, size: r.size });
          send({ type: "done", id: deps.id, name: r.name, size: r.size, url: "/f/" + deps.id });
        } catch (e) {
          try {
            await deps.remove();
          } catch {}
          if (!(e instanceof RemoteError)) deps.onLog?.(e);
          send({ type: "error", error: e instanceof RemoteError ? e.message : "转存失败，请稍后重试" });
        } finally {
          finish();
          closed = true;
          try {
            controller.close();
          } catch {}
        }
      })();
    },
    cancel() {
      closed = true;
      // 不能在这里同步 abort：Bun 1.3 在客户端断开的回调里同步中止流式 PUT，
      // 下一次流式请求会触发原生段错误（Windows 实测），挪到下一个事件循环就没事。
      setTimeout(() => abort.abort(), 0);
    },
  });
}
