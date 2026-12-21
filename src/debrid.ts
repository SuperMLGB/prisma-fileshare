// 磁力 / 种子 / 网盘链接解析（外挂 Real-Debrid、AllDebrid 这类 debrid 服务）：
// 本站不直接跑 BT，而是把磁力或种子交给解析服务，等它下载完成后拿回 HTTPS 直链，
// 再复用现有的「链接转存」逻辑把文件流式拉进桶存储。
import { sanitizeFileName } from "./remote.ts";

export type DebridProvider = "realdebrid" | "alldebrid";

export class DebridError extends Error {
  kind: "auth" | "unsupported" | "notready" | "limit" | "other";
  constructor(message: string, kind: "auth" | "unsupported" | "notready" | "limit" | "other" = "other") {
    super(message);
    this.kind = kind;
  }
}

export type DebridFile = { id: string; name: string; size: number };
export type TorrentStatus = "converting" | "selecting" | "downloading" | "ready" | "error";
export type TorrentInfo = {
  id: string;
  name: string;
  status: TorrentStatus;
  progress: number; // 0-100
  files: DebridFile[];
  selectedIds: string[];
  error?: string;
};

export type DebridClient = {
  provider: DebridProvider;
  addMagnet(magnet: string): Promise<string>;
  addTorrent(bytes: Uint8Array, filename: string): Promise<string>;
  getTorrent(id: string): Promise<TorrentInfo>;
  selectFiles(id: string, fileIds: string[]): Promise<void>;
  getDownloadLink(id: string, fileId: string): Promise<{ url: string; name: string; size: number }>;
  unrestrict(url: string): Promise<{ url: string; name?: string; size?: number }>;
  getUser(): Promise<{ username?: string; premium?: boolean }>;
};

export function isMagnetLink(s: string): boolean {
  return /^magnet:\?/i.test(s) && /xt=urn:/i.test(s);
}

// 百度网盘、夸克、阿里云盘等国内网盘：解析服务不支持，直链抓取也只会拿到网页
const CN_PAN_DOMAINS = [
  "pan.baidu.com",
  "yun.baidu.com",
  "baidu.com",
  "pan.quark.cn",
  "quark.cn",
  "aliyundrive.com",
  "alipan.com",
  "115.com",
  "115cdn.com",
  "cloud.189.cn",
  "caiyun.139.com",
  "pan.xunlei.com",
  "pan.123pan.com",
  "123pan.com",
  "123684.com",
  "lanzou.com",
  "lanzoui.com",
  "lanzoux.com",
  "lanzouw.com",
];
export function isCnPanHost(host: string): boolean {
  const h = host.toLowerCase();
  return CN_PAN_DOMAINS.some((d) => h === d || h.endsWith("." + d));
}

function baseName(p: string): string {
  const seg = p.split("/").filter(Boolean).pop() ?? p;
  return seg;
}

function cleanFileName(raw: string, fallback: string): string {
  return sanitizeFileName(baseName(raw)) || fallback;
}

function clampProgress(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(100, Math.round(v)));
}

function netError(e: unknown): DebridError {
  const name = (e as { name?: string } | null)?.name ?? "";
  if (name === "TimeoutError" || name === "AbortError") return new DebridError("连接解析服务超时，稍后再试", "other");
  return new DebridError("连接解析服务失败，稍后再试", "other");
}

// ===================== Real-Debrid =====================

const rdBase = () => process.env.FS_RD_BASE || "https://api.real-debrid.com/rest/1.0";

async function rdRequest(
  token: string,
  method: string,
  path: string,
  opts: { form?: Record<string, string>; body?: BodyInit; contentType?: string; timeoutMs?: number } = {},
): Promise<any> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
  let body: BodyInit | undefined;
  if (opts.form) {
    body = new URLSearchParams(opts.form).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
  } else if (opts.body !== undefined) {
    body = opts.body;
    headers["content-type"] = opts.contentType ?? "application/octet-stream";
  }
  let res: Response;
  try {
    res = await fetch(rdBase() + path, { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 25000) });
  } catch (e) {
    throw netError(e);
  }
  if (res.status === 204) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const code = Number(json?.error_code ?? 0);
    if (code === 8 || res.status === 401) throw new DebridError("Real-Debrid Token 无效或已过期，请重新填写", "auth");
    if (code === 16 || code === 20) throw new DebridError("Real-Debrid 不支持这个网盘/链接", "unsupported");
    if (code === 23) throw new DebridError("Real-Debrid 流量已用完", "limit");
    if (code === 36) throw new DebridError("Real-Debrid 触发公平使用限制，稍后再试", "limit");
    if (code === 35) throw new DebridError("Real-Debrid 拒绝了这个文件（版权或违规）", "other");
    if (code === 34 || code === 5 || res.status === 429) throw new DebridError("Real-Debrid 请求太频繁，稍后再试", "limit");
    if (code === 24) throw new DebridError("文件已失效或被删除", "other");
    if (code === 29) throw new DebridError("种子太大了，超出 Real-Debrid 限制", "other");
    if (code === 30) throw new DebridError("种子文件无效", "other");
    const msg = json?.error ? String(json.error) : `HTTP ${res.status}`;
    throw new DebridError("Real-Debrid 返回错误：" + msg, "other");
  }
  return json;
}

function makeRealDebrid(token: string): DebridClient {
  return {
    provider: "realdebrid",
    async addMagnet(magnet) {
      const r = await rdRequest(token, "POST", "/torrents/addMagnet", { form: { magnet } });
      if (!r?.id) throw new DebridError("Real-Debrid 没有返回种子编号", "other");
      return String(r.id);
    },
    async addTorrent(bytes, filename) {
      const r = await rdRequest(token, "PUT", "/torrents/addTorrent", {
        body: bytes as unknown as BodyInit,
        contentType: "application/x-bittorrent",
      });
      if (!r?.id) throw new DebridError("Real-Debrid 没有返回种子编号", "other");
      return String(r.id);
    },
    async getTorrent(id) {
      const info = await rdRequest(token, "GET", `/torrents/info/${encodeURIComponent(id)}`);
      const raw = String(info?.status ?? "");
      let status: TorrentStatus;
      let error: string | undefined;
      if (raw === "magnet_conversion") status = "converting";
      else if (raw === "waiting_files_selection") status = "selecting";
      else if (["queued", "downloading", "compressing", "uploading"].includes(raw)) status = "downloading";
      else if (raw === "downloaded") status = "ready";
      else {
        status = "error";
        if (raw === "virus") error = "种子里的文件被标记为病毒，已拦截";
        else if (raw === "dead") error = "死种：没有可用的做种资源";
        else if (raw === "magnet_error") error = "磁力链接解析失败，链接可能无效";
        else error = "种子下载失败（可能无资源或违规）";
      }
      const rawFiles = Array.isArray(info?.files) ? info.files : [];
      const files: DebridFile[] = rawFiles
        .map((f: any) => ({
          id: String(f.id),
          name: String(f.path ?? "").replace(/^\/+/, "") || `file-${f.id}`,
          size: Number(f.bytes ?? 0),
        }))
        .sort((a: DebridFile, b: DebridFile) => b.size - a.size);
      const selectedIds = rawFiles.filter((f: any) => Number(f.selected) === 1).map((f: any) => String(f.id));
      return {
        id,
        name: String(info?.filename ?? info?.original_filename ?? "种子任务"),
        status,
        progress: clampProgress(info?.progress),
        files,
        selectedIds,
        error,
      };
    },
    async selectFiles(id, fileIds) {
      await rdRequest(token, "POST", `/torrents/selectFiles/${encodeURIComponent(id)}`, {
        form: { files: fileIds.join(",") },
      });
    },
    async getDownloadLink(id, fileId) {
      const info = await rdRequest(token, "GET", `/torrents/info/${encodeURIComponent(id)}`);
      if (String(info?.status ?? "") !== "downloaded") throw new DebridError("种子还没下载完，再等等", "notready");
      const rawFiles: any[] = Array.isArray(info?.files) ? info.files : [];
      const selected = rawFiles.filter((f) => Number(f.selected) === 1);
      const links: string[] = Array.isArray(info?.links) ? info.links.map(String) : [];
      if (links.length === 0) throw new DebridError("Real-Debrid 没有给出下载链接", "other");
      let idx = selected.findIndex((f) => String(f.id) === String(fileId));
      if (idx < 0) {
        if (selected.length === 1) idx = 0;
        else if (selected.length === 0 && rawFiles.length === 1) idx = 0;
        else throw new DebridError("没有选中这个文件，请重新选择", "other");
      }
      let link: string | undefined;
      if (links.length === selected.length) link = links[idx];
      else if (links.length === 1) link = links[0];
      else throw new DebridError("Real-Debrid 把这个文件拆成了多段，暂不支持转存", "other");
      if (!link) throw new DebridError("Real-Debrid 没有给出下载链接", "other");
      const un = await rdRequest(token, "POST", "/unrestrict/link", { form: { link } });
      if (!un?.download) throw new DebridError("Real-Debrid 解锁下载链接失败", "other");
      const f = rawFiles.find((x) => String(x.id) === String(fileId));
      const rawName = String(un.filename ?? (f?.path ? baseName(String(f.path)) : ""));
      const size = Number(un.filesize ?? f?.bytes ?? 0);
      return { url: String(un.download), name: cleanFileName(rawName, "file-" + id), size: Number.isFinite(size) ? size : 0 };
    },
    async unrestrict(url) {
      const un = await rdRequest(token, "POST", "/unrestrict/link", { form: { link: url }, timeoutMs: 12000 });
      if (!un?.download) throw new DebridError("Real-Debrid 解锁下载链接失败", "other");
      const size = Number(un.filesize ?? 0);
      return {
        url: String(un.download),
        name: un.filename ? cleanFileName(String(un.filename), "") : undefined,
        size: Number.isFinite(size) && size > 0 ? size : undefined,
      };
    },
    async getUser() {
      const u = await rdRequest(token, "GET", "/user", { timeoutMs: 12000 });
      return { username: u?.username ? String(u.username) : undefined, premium: u?.type === "premium" || Number(u?.premium) > 0 };
    },
  };
}

// ===================== AllDebrid =====================

const adBase = () => process.env.FS_AD_BASE || "https://api.alldebrid.com/v4";
const AD_AGENT = "prisma-fileshare";

async function adRequest(
  token: string,
  method: string,
  path: string,
  opts: { form?: Record<string, string>; formData?: FormData; timeoutMs?: number } = {},
): Promise<any> {
  const url = `${adBase()}${path}${path.includes("?") ? "&" : "?"}agent=${AD_AGENT}`;
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
  let body: BodyInit | undefined;
  if (opts.formData) body = opts.formData;
  else if (opts.form) {
    body = new URLSearchParams(opts.form).toString();
    headers["content-type"] = "application/x-www-form-urlencoded";
  }
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 25000) });
  } catch (e) {
    throw netError(e);
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok || json?.status === "error") {
    const err = json?.error ?? {};
    const code = String(err.code ?? "");
    const msg = String(err.message ?? (res.status ? `HTTP ${res.status}` : "未知错误"));
    if (res.status === 401 || res.status === 403 || /AUTH_BAD_APIKEY|AUTH_MISSING_APIKEY/i.test(code)) {
      throw new DebridError("AllDebrid Token 无效或已过期，请重新填写", "auth");
    }
    if (/NOT_SUPPORTED|HOST_NOT_SUPPORTED|NO_SERVER|LINK_IS_MISSING/i.test(code)) {
      throw new DebridError("AllDebrid 不支持这个网盘/链接", "unsupported");
    }
    if (/NO_INSTANT|LINK_TOO_MANY|TOO_MANY/i.test(code)) throw new DebridError("AllDebrid 请求太频繁，稍后再试", "limit");
    if (/AUTH_ACCOUNT_NOT_ACTIVATED|ACCOUNT_LOCKED/i.test(code)) throw new DebridError("AllDebrid 账号不可用：" + msg, "auth");
    throw new DebridError("AllDebrid 返回错误：" + msg, "other");
  }
  return json?.data ?? {};
}

function adLinkOf(l: any): { link: string; name: string; size: number } | null {
  if (typeof l === "string") return { link: l, name: "", size: 0 };
  if (l && typeof l.link === "string") {
    return { link: l.link, name: String(l.filename ?? l.name ?? ""), size: Number(l.size ?? 0) };
  }
  return null;
}

function makeAllDebrid(token: string): DebridClient {
  const parseOne = async (id: string): Promise<any> => {
    const data = await adRequest(token, "GET", `/magnet/status?id=${encodeURIComponent(id)}`);
    const magnets = data?.magnets;
    if (Array.isArray(magnets)) return magnets.find((m: any) => String(m?.id) === String(id)) ?? magnets[0] ?? null;
    if (magnets && typeof magnets === "object") return magnets;
    return null;
  };
  const toInfo = (id: string, m: any): TorrentInfo => {
    const rawStatus = String(m?.status ?? "");
    const links: any[] = Array.isArray(m?.links) ? m.links : [];
    const files: DebridFile[] = links
      .map((l, i) => {
        const x = adLinkOf(l);
        if (!x) return null;
        return { id: String(i), name: cleanFileName(x.name, `file-${i}`), size: x.size };
      })
      .filter(Boolean) as DebridFile[];
    files.sort((a, b) => b.size - a.size);
    // 排序后 id 仍是原始下标，后面按 id 取 links 下标
    let status: TorrentStatus;
    let error: string | undefined;
    const errText = m?.error ? String(typeof m.error === "string" ? m.error : m.error.message ?? "未知错误") : "";
    if (errText || /error|failed|dead/i.test(rawStatus)) {
      status = "error";
      error = errText || "AllDebrid 种子下载失败（可能无资源或违规）";
    } else if (files.length > 0 || /ready|finished|completed/i.test(rawStatus)) {
      status = "ready";
    } else if (/processing|queue|starting|converting|uploading|compressing|downloading/i.test(rawStatus)) {
      status = /downloading|uploading|compressing/i.test(rawStatus) ? "downloading" : "converting";
    } else {
      const code = Number(m?.statusCode ?? 0);
      if (code >= 4) status = "ready";
      else if (code >= 2) status = "downloading";
      else status = "converting";
    }
    const size = Number(m?.size ?? 0);
    const downloaded = Number(m?.downloaded ?? 0);
    let progress = 0;
    if (status === "ready") progress = 100;
    else if (size > 0 && downloaded > 0) progress = clampProgress((downloaded / size) * 100);
    return {
      id,
      name: String(m?.filename ?? "种子任务"),
      status,
      progress,
      files,
      selectedIds: [],
      error,
    };
  };
  return {
    provider: "alldebrid",
    async addMagnet(magnet) {
      const form = new URLSearchParams();
      form.append("magnets[]", magnet);
      let res: Response;
      try {
        res = await fetch(`${adBase()}/magnet/upload?agent=${AD_AGENT}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
          body: form.toString(),
          signal: AbortSignal.timeout(25000),
        });
      } catch (e) {
        throw netError(e);
      }
      const text = await res.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch {}
      if (!res.ok || json?.status === "error") {
        if (res.status === 401 || res.status === 403) throw new DebridError("AllDebrid Token 无效或已过期，请重新填写", "auth");
        throw new DebridError("AllDebrid 返回错误：" + String(json?.error?.message ?? `HTTP ${res.status}`), "other");
      }
      const item = json?.data?.magnets?.[0];
      if (!item?.id) throw new DebridError("AllDebrid 没有返回种子编号：" + String(item?.error ?? "未知原因"), "other");
      return String(item.id);
    },
    async addTorrent(bytes, filename) {
      const fd = new FormData();
      fd.append("files[]", new Blob([bytes as unknown as BlobPart], { type: "application/x-bittorrent" }), filename);
      const data = await adRequest(token, "POST", "/magnet/upload/file", { formData: fd });
      const item = data?.files?.[0] ?? data?.magnets?.[0];
      if (!item?.id) throw new DebridError("AllDebrid 没有返回种子编号：" + String(item?.error ?? "未知原因"), "other");
      return String(item.id);
    },
    async getTorrent(id) {
      const m = await parseOne(id);
      if (!m) throw new DebridError("AllDebrid 找不到这个种子任务", "other");
      return toInfo(id, m);
    },
    async selectFiles() {
      // AllDebrid 不支持在 API 里挑文件，整包下载完成后从 links 里选一个
    },
    async getDownloadLink(id, fileId) {
      const m = await parseOne(id);
      if (!m) throw new DebridError("AllDebrid 找不到这个种子任务", "other");
      const info = toInfo(id, m);
      if (info.status !== "ready") throw new DebridError("种子还没下载完，再等等", "notready");
      const links: any[] = Array.isArray(m?.links) ? m.links : [];
      const raw = links[Number(fileId)];
      const x = adLinkOf(raw);
      if (!x) throw new DebridError("AllDebrid 没有给出下载链接", "other");
      const data = await adRequest(token, "GET", `/link/unlock?link=${encodeURIComponent(x.link)}`);
      if (!data?.link) throw new DebridError("AllDebrid 解锁下载链接失败", "other");
      const size = Number(data.size ?? x.size ?? 0);
      return {
        url: String(data.link),
        name: cleanFileName(String(data.filename ?? x.name ?? ""), "file-" + id),
        size: Number.isFinite(size) ? size : 0,
      };
    },
    async unrestrict(url) {
      const data = await adRequest(token, "GET", `/link/unlock?link=${encodeURIComponent(url)}`, { timeoutMs: 12000 });
      if (!data?.link) throw new DebridError("AllDebrid 解锁下载链接失败", "other");
      const size = Number(data.size ?? 0);
      return {
        url: String(data.link),
        name: data.filename ? cleanFileName(String(data.filename), "") : undefined,
        size: Number.isFinite(size) && size > 0 ? size : undefined,
      };
    },
    async getUser() {
      const data = await adRequest(token, "GET", "/user", { timeoutMs: 12000 });
      const u = data?.user ?? data;
      return { username: u?.username ? String(u.username) : undefined, premium: Boolean(u?.isPremium ?? u?.premium) };
    },
  };
}

export function createDebridClient(provider: DebridProvider, token: string): DebridClient {
  return provider === "alldebrid" ? makeAllDebrid(token) : makeRealDebrid(token);
}
