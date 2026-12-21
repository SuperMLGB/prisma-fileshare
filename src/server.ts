// 文件分享站 — Prisma Compute 免费档演示项目
// 文件本体存在 Prisma 的 S3 桶存储里，文件名/大小等信息存在 Postgres 里。
// 上传生成分享链接，别人点开就能下载。
import { SQL } from "bun";
import service from "./service.ts";
import { PREVIEW_LIBS, PREVIEW_CSS, PREVIEW_JS, previewKind, mimeFor, needsSandbox } from "./preview.ts";
import { ALLOW_PRIVATE_FETCH, RemoteError, assertUrlAllowed, startFetchJob } from "./remote.ts";

const { db, store } = service.load();
const s3 = new Bun.S3Client({
  endpoint: store.url,
  bucket: store.bucket,
  accessKeyId: store.accessKeyId,
  secretAccessKey: store.secretAccessKey,
});

const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 单个文件上限 1GB（流式传输，不占内存）
const MAX_ACTIVE_FETCHES = 3; // 同时最多转存 3 个链接，避免免费档额度被跑干
let activeFetches = 0;

// 数据库连接：Prisma Compute 免费档空闲时会把实例休眠（内存快照），恢复后休眠前的数据库连接
// 可能已经失效，直接查会一直等不到回应，超过平台 60 秒就变成 504 Gateway Timeout。
// 所以这里：连接用完尽快关（idleTimeout 短，休眠时尽量不留连接）、建连有超时、
// 查询加超时、超时/出错就丢掉旧连接换新的再试一次，全部失败则返回友好提示页而不是干等。
const DB_TIMEOUTS = (process.env.FS_DB_TIMEOUTS ?? "8000,25000").split(",").map(Number).filter((n) => n > 0); // 第一次最多等 8 秒，换新连接后第二次最多等 25 秒（合计 < 平台 60 秒上限）；环境变量仅供测试缩短
function createSql() {
  return new SQL({ url: db.url, max: 1, idleTimeout: 2, connectionTimeout: 8, maxLifetime: 120, prepare: false });
}
let sql = createSql();

class DbUnavailableError extends Error {}

async function resetSql() {
  const old = sql;
  sql = createSql();
  try {
    await old.close({ timeout: 1 });
  } catch {}
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DbUnavailableError("数据库响应超时")), ms);
  });
  return Promise.race([p, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// 所有数据库操作都走这里：单次超时/出错就丢掉旧连接，换一条新连接再试一次
async function dbQuery<T>(fn: (conn: SQL) => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < DB_TIMEOUTS.length; i++) {
    const conn = sql;
    try {
      return await withTimeout(Promise.resolve().then(() => fn(conn)), DB_TIMEOUTS[i]!);
    } catch (e) {
      lastErr = e;
      console.error(`数据库查询失败（第 ${i + 1} 次尝试）：`, e);
      if (i < DB_TIMEOUTS.length - 1) await resetSql();
    }
  }
  throw lastErr instanceof DbUnavailableError ? lastErr : new DbUnavailableError("数据库暂时不可用");
}

// 数据库连接在休眠/唤醒时可能冒出意外错误：只记日志，别让进程崩掉（崩了就是 502 循环）
process.on("uncaughtException", (err) => console.error("uncaughtException", err));
process.on("unhandledRejection", (err) => console.error("unhandledRejection", err));

async function initDb() {
  await dbQuery((conn) => conn`
    CREATE TABLE IF NOT EXISTS file_meta (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      size BIGINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // 分享密码：每个文件单独设，在文件卡片上改；存明文方便点小眼睛查看（旧版存的哈希也认）
  await dbQuery((conn) => conn`ALTER TABLE file_meta ADD COLUMN IF NOT EXISTS password TEXT`);
  // 网站登录密码（可选）：存在数据库里，在首页就能设置/修改，不用改代码。
  // 设置后只有输对密码的人能打开首页、上传、删除；分享链接照常给别人打开，不受影响。
  await dbQuery((conn) => conn`CREATE TABLE IF NOT EXISTS site_config (key TEXT PRIMARY KEY, value TEXT)`);
}

function hashPassword(pw: string): string {
  return new Bun.CryptoHasher("sha256").update(pw).digest("hex");
}
// 解锁后发给浏览器的通行证：由文件 id + 密码哈希算出，改不了、猜不到
function unlockToken(id: string, pwHash: string): string {
  return new Bun.CryptoHasher("sha256").update(`${id}:${pwHash}`).digest("hex");
}

let adminPwHash: string | null = null;
let adminPwLoaded = false;
async function loadAdminPw() {
  const rows = (await dbQuery((conn) => conn`SELECT value FROM site_config WHERE key = 'admin_password'`)) as { value: string }[];
  adminPwHash = rows.length ? rows[0]!.value : null;
  adminPwLoaded = true;
}
try {
  await initDb();
  await loadAdminPw();
} catch (e) {
  // 启动时数据库可能还没就绪：不退出，后面请求进来会再补读登录密码，查询也会自动重连重试
  console.error("启动时初始化数据库失败，稍后请求会自动重试：", e);
}

function adminToken(): string {
  return new Bun.CryptoHasher("sha256").update(`admin:${adminPwHash}`).digest("hex");
}
async function isAuthed(req: Request): Promise<boolean> {
  if (!adminPwLoaded) await loadAdminPw(); // 数据库暂时不可用会抛 DbUnavailableError，由外层返回友好提示页
  if (!adminPwHash) return true;
  const cookie = req.headers.get("cookie") ?? "";
  const token = cookie.match(/fs_admin=([a-f0-9]+)/)?.[1];
  return token === adminToken();
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function fmtSize(n: number): string {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + " MB";
  return (n / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

function newId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  const buf = new Uint8Array(10);
  crypto.getRandomValues(buf);
  for (const b of buf) id += chars[b % chars.length];
  return id;
}

// 按扩展名给文件分个类，页面上显示不同颜色的标签
function fileKind(name: string): { tag: string; cls: string } {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "heif", "tif", "tiff"].includes(ext)) return { tag: "IMG", cls: "img" };
  if (["mp4", "mov", "mkv", "webm", "avi", "m4v", "3gp"].includes(ext)) return { tag: "VID", cls: "vid" };
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "flac"].includes(ext)) return { tag: "AUD", cls: "aud" };
  if (["zip", "rar", "7z", "tar", "gz", "epub"].includes(ext)) return { tag: "ZIP", cls: "zip" };
  if (["pdf"].includes(ext)) return { tag: "PDF", cls: "pdf" };
  if (["doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "json", "log"].includes(ext)) return { tag: "DOC", cls: "doc" };
  if (["exe", "msi", "dmg", "apk"].includes(ext)) return { tag: "APP", cls: "app" };
  return { tag: "BIN", cls: "gen" };
}

type FileRow = { id: string; name: string; mime: string; size: number; created_at: string; password: string | null };

async function listFiles(): Promise<FileRow[]> {
  const rows = await dbQuery((conn) => conn`
    SELECT id, name, mime, size, created_at, password FROM file_meta ORDER BY created_at DESC
  `);
  return rows as FileRow[];
}

async function renderHome(url?: URL): Promise<Response> {
  const pwErr = url?.searchParams.has("pwerr") ?? false;
  const files = await listFiles();
  const total = files.reduce((s, f) => s + Number(f.size), 0);
  // 每个方块约 500MB，最多 20 格（约 10GB），只做视觉参考
  const blocks = Math.min(20, Math.round(total / (500 * 1024 * 1024)));
  const asciiBar = "█".repeat(blocks) + "░".repeat(20 - blocks);
  const cards = files
    .map((f) => {
      const k = fileKind(f.name);
      // 图片/视频/音频/PDF/Office/压缩包/电子书/文本都可以在页面里直接预览
      const pkind = previewKind(f.name, f.mime);
      const canPreview = pkind !== "none";
      // 旧版密码存的是哈希（64 位十六进制），看不到原文；新版存明文，点小眼睛能看
      const legacyPw = f.password && /^[a-f0-9]{64}$/.test(f.password);
      const pwDisplay = legacyPw ? "（旧版加密存储，看不到原文，改一次就能看了）" : (f.password ?? "");
      return `<div class="card" data-id="${f.id}" data-locked="${f.password ? "1" : "0"}" data-name="${esc(f.name)}" data-kind="${pkind}" data-size="${Number(f.size)}">
        <div class="tag ${k.cls}">[${k.tag}]</div>
        <div class="meta">
          <div class="fname" title="${esc(f.name)}">${esc(f.name)}</div>
          <div class="fsub">${fmtSize(Number(f.size))} · ${new Date(f.created_at).toLocaleString("zh-CN", { hour12: false })}${f.password ? " · 🔒 密码保护" : ""} <span class="pwshow" id="pw-${f.id}" style="display:none">密码：${esc(pwDisplay)}</span></div>
        </div>
        <div class="actions">
          ${canPreview ? `<button class="btn" onclick="preview('${f.id}')">预览</button>` : ""}
          <button class="btn primary" onclick="copyLink('${f.id}')">复制链接</button>
          <button class="btn" onclick="copyDirectLink('${f.id}')" title="复制直接下载链接，点开就下载，不进预览页">复制直链</button>
          <a href="/f/${f.id}?dl=1"><button class="btn">下载</button></a>
          ${f.password
            ? `<button class="btn" onclick="togglePw('${f.id}')" title="查看密码">👁</button><button class="btn" onclick="setFilePassword('${f.id}', true)">改密码</button>`
            : `<button class="btn" onclick="setFilePassword('${f.id}', false)">设密码</button>`}
          <form method="post" action="/delete/${f.id}" style="display:inline" onsubmit="return confirm('删除这个文件？')">
            <button class="btn danger" type="submit">删除</button>
          </form>
        </div>
      </div>`;
    })
    .join("");
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>文件分享站 // FILESHARE</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  :root {
    --bg: #05080d;
    --panel: #0a0f16;
    --panel2: #0d141f;
    --line: #1c2b3a;
    --green: #00ff9d;
    --cyan: #00d4ff;
    --dim: #5f7a8c;
    --text: #c9e7d4;
    --red: #ff3860;
  }
  body {
    font-family: ui-monospace, "JetBrains Mono", "Cascadia Mono", Consolas, "PingFang SC", "Microsoft YaHei", monospace;
    background:
      linear-gradient(rgba(0,255,157,.035) 1px, transparent 1px),
      linear-gradient(90deg, rgba(0,255,157,.035) 1px, transparent 1px),
      radial-gradient(900px 500px at 50% -10%, rgba(0,212,255,.10), transparent 60%),
      var(--bg);
    background-size: 36px 36px, 36px 36px, 100% 100%, 100% 100%;
    color: var(--text);
    min-height: 100vh;
  }
  body::after {
    content: ""; position: fixed; inset: 0; pointer-events: none; z-index: 50;
    background: repeating-linear-gradient(0deg, rgba(0,0,0,.14) 0 1px, transparent 1px 3px);
    mix-blend-mode: overlay;
  }
  .wrap { max-width: 880px; margin: 0 auto; padding: 32px 16px 56px; position: relative; z-index: 1; }
  .term { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; box-shadow: 0 0 0 1px rgba(0,255,157,.06), 0 18px 50px rgba(0,0,0,.55); }
  .term-bar { display: flex; align-items: center; gap: 8px; padding: 10px 14px; background: var(--panel2); border-bottom: 1px solid var(--line); }
  .dot { width: 11px; height: 11px; border-radius: 50%; }
  .dot.r { background: #ff5f57; } .dot.y { background: #febc2e; } .dot.g { background: #28c840; }
  .term-title { margin-left: 8px; font-size: 12.5px; color: var(--dim); letter-spacing: .5px; }
  .term-body { padding: 22px 22px 8px; }
  .prompt { font-size: 13px; color: var(--dim); margin-bottom: 6px; }
  .prompt .user { color: var(--green); }
  .prompt .path { color: var(--cyan); }
  h1 { font-size: 30px; color: var(--green); text-shadow: 0 0 18px rgba(0,255,157,.45); letter-spacing: 1px; margin-bottom: 6px; }
  h1 .en { color: var(--cyan); font-size: 15px; letter-spacing: 3px; margin-left: 10px; text-shadow: 0 0 12px rgba(0,212,255,.5); }
  .tagline { color: var(--dim); font-size: 13.5px; margin-bottom: 18px; }
  .cursor { display: inline-block; width: 9px; height: 17px; background: var(--green); vertical-align: -3px; margin-left: 6px; animation: blink 1s steps(1) infinite; box-shadow: 0 0 8px rgba(0,255,157,.7); }
  @keyframes blink { 50% { opacity: 0; } }
  .usage { border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin-bottom: 16px; background: rgba(0,255,157,.03); font-size: 13px; }
  .usage-top { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 6px; color: var(--dim); margin-bottom: 8px; }
  .usage-top b { color: var(--green); }
  .ascii { color: var(--green); letter-spacing: 1px; font-size: 13px; text-shadow: 0 0 8px rgba(0,255,157,.5); white-space: nowrap; overflow: hidden; }
  #drop { border: 1.5px dashed rgba(0,255,157,.45); border-radius: 10px; background: rgba(0,255,157,.03); padding: 38px 20px 32px; text-align: center; cursor: pointer; transition: all .15s; margin-bottom: 18px; }
  #drop:hover, #drop.over { border-color: var(--green); background: rgba(0,255,157,.08); box-shadow: 0 0 24px rgba(0,255,157,.18) inset, 0 0 18px rgba(0,255,157,.12); }
  #drop .icon { width: 58px; height: 58px; margin: 0 auto 12px; border: 1px solid rgba(0,255,157,.4); border-radius: 12px; display: flex; align-items: center; justify-content: center; background: rgba(0,255,157,.06); }
  #drop .icon svg { width: 30px; height: 30px; }
  #drop .big { font-size: 17px; font-weight: 700; color: var(--green); margin-bottom: 6px; text-shadow: 0 0 10px rgba(0,255,157,.35); }
  #drop .small { color: var(--dim); font-size: 12.5px; }
  #progress { display: none; border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin-bottom: 18px; background: rgba(0,212,255,.04); font-size: 13px; }
  #progress .pname { color: var(--cyan); margin-bottom: 8px; word-break: break-all; }
  #pfill-wrap { height: 10px; background: #0d1a24; border: 1px solid var(--line); border-radius: 4px; overflow: hidden; }
  #pfill { height: 100%; width: 0%; background: repeating-linear-gradient(45deg, var(--green) 0 10px, #00cc7d 10px 20px); transition: width .2s; }
  .urlrow { padding: 12px 14px; margin-bottom: 12px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; font-size: 12.5px; color: var(--dim); }
  .urlrow-label { margin-bottom: 8px; }
  .urlrow-form { display: flex; gap: 8px; flex-wrap: wrap; }
  .urlrow-form input { background: #04070b; border: 1px solid var(--line); border-radius: 6px; color: var(--text); padding: 8px 10px; font: inherit; outline: none; min-width: 0; }
  .urlrow-form input:focus { border-color: var(--green); }
  #url-input { flex: 1 1 300px; }
  #url-name { flex: 0 1 170px; }
  .urlrow-form .btn { padding: 8px 14px; }
  .urlrow-form .btn:disabled { opacity: .5; cursor: wait; }
  .urlrow-hint { color: #3f5a6b; font-size: 11.5px; margin-top: 8px; }
  #fprogress { display: none; border: 1px solid var(--line); border-radius: 8px; padding: 12px 16px; margin-bottom: 18px; background: rgba(0,212,255,.04); font-size: 13px; }
  #fprogress .pname { color: var(--cyan); margin-bottom: 8px; word-break: break-all; }
  .fhead { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
  .fhead .pname { flex: 1; margin-bottom: 0; }
  #url-cancel { padding: 3px 10px; font-size: 12px; flex-shrink: 0; }
  #fpfill-wrap { height: 10px; background: #0d1a24; border: 1px solid var(--line); border-radius: 4px; overflow: hidden; }
  #fpfill { height: 100%; width: 0%; background: repeating-linear-gradient(45deg, var(--green) 0 10px, #00cc7d 10px 20px); transition: width .2s; }
  .list-title { font-size: 13px; color: var(--cyan); letter-spacing: 1px; margin: 4px 2px 12px; }
  .list-title::before { content: "> "; color: var(--green); }
  .card { display: flex; align-items: center; gap: 14px; background: var(--panel2); border: 1px solid var(--line); border-left: 3px solid var(--green); border-radius: 8px; padding: 13px 16px; margin-bottom: 10px; transition: border-color .15s, box-shadow .15s; }
  .card:hover { border-color: rgba(0,255,157,.5); box-shadow: 0 0 16px rgba(0,255,157,.10); }
  .tag { flex-shrink: 0; font-size: 12px; font-weight: 700; letter-spacing: 1px; padding: 7px 9px; border: 1px solid; border-radius: 6px; }
  .tag.img { color: #ffb86b; border-color: rgba(255,184,107,.5); background: rgba(255,184,107,.07); }
  .tag.vid { color: #ff7edb; border-color: rgba(255,126,219,.5); background: rgba(255,126,219,.07); }
  .tag.aud { color: #7dd3fc; border-color: rgba(125,211,252,.5); background: rgba(125,211,252,.07); }
  .tag.zip { color: #cbd5e1; border-color: rgba(203,213,225,.4); background: rgba(203,213,225,.06); }
  .tag.pdf { color: #ff6b81; border-color: rgba(255,107,129,.5); background: rgba(255,107,129,.07); }
  .tag.doc { color: #6ea8ff; border-color: rgba(110,168,255,.5); background: rgba(110,168,255,.07); }
  .tag.app { color: #4ade80; border-color: rgba(74,222,128,.5); background: rgba(74,222,128,.07); }
  .tag.gen { color: #94a3b8; border-color: rgba(148,163,184,.4); background: rgba(148,163,184,.06); }
  .meta { flex: 1; min-width: 0; }
  .fname { font-size: 14.5px; font-weight: 600; color: #e6f5ec; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fsub { font-size: 12px; color: var(--dim); margin-top: 3px; }
  .actions { display: flex; gap: 8px; flex-shrink: 0; }
  .btn { font-family: inherit; border: 1px solid var(--line); background: transparent; border-radius: 6px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; color: var(--text); transition: all .15s; }
  .btn:hover { border-color: var(--cyan); color: var(--cyan); box-shadow: 0 0 10px rgba(0,212,255,.25); }
  .btn.primary { border-color: rgba(0,255,157,.6); color: var(--green); background: rgba(0,255,157,.08); }
  .btn.primary:hover { background: rgba(0,255,157,.16); box-shadow: 0 0 12px rgba(0,255,157,.35); color: var(--green); }
  .btn.danger { color: #ff7b93; }
  .btn.danger:hover { border-color: var(--red); color: var(--red); box-shadow: 0 0 10px rgba(255,56,96,.3); }
  .empty { text-align: center; color: var(--dim); padding: 34px 0 16px; font-size: 13.5px; }
  .empty .big { color: var(--green); font-size: 15px; margin-bottom: 6px; }
  footer { text-align: center; color: #3f5a6b; font-size: 12px; margin-top: 20px; line-height: 1.9; padding-bottom: 14px; }
  #toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%) translateY(20px); background: #04140b; color: var(--green); border: 1px solid rgba(0,255,157,.55); padding: 10px 18px; border-radius: 6px; font-size: 13.5px; opacity: 0; pointer-events: none; transition: all .25s; max-width: 90vw; text-align: center; box-shadow: 0 0 20px rgba(0,255,157,.25); z-index: 60; }
  #toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  .pv-overlay { position: fixed; inset: 0; background: rgba(2,6,10,.82); backdrop-filter: blur(3px); z-index: 70; display: flex; align-items: center; justify-content: center; padding: 18px; }
  .pv-win { width: min(880px, 100%); max-height: 92vh; display: flex; flex-direction: column; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; box-shadow: 0 0 0 1px rgba(0,255,157,.08), 0 24px 60px rgba(0,0,0,.6); }
  .pv-close { margin-left: auto; background: transparent; border: 1px solid var(--line); color: var(--text); width: 26px; height: 26px; border-radius: 6px; cursor: pointer; font-size: 15px; line-height: 1; }
  .pv-close:hover { border-color: var(--red); color: var(--red); }
  .pv-body { overflow: auto; display: flex; align-items: center; justify-content: center; background: #04070b; min-height: 200px; }
  .pv-body img { max-width: 100%; max-height: 78vh; display: block; }
  .pv-body video { width: 100%; max-height: 78vh; display: block; background: #000; }
  .pv-body audio { width: 92%; margin: 28px 0; }
  .pv-body iframe { width: 100%; height: 76vh; border: 0; background: #fff; }
  .pv-body pre { width: 100%; max-height: 76vh; overflow: auto; padding: 16px 18px; font-size: 12.5px; line-height: 1.6; color: var(--text); white-space: pre-wrap; word-break: break-word; text-align: left; }
  .pwrow { display: flex; align-items: center; gap: 10px; margin-top: 12px; padding: 10px 14px; background: var(--panel); border: 1px solid var(--line); border-radius: 10px; font-size: 12.5px; color: var(--muted); }
  .pwshow { color: var(--green); }
  .pwrow input { flex: 1; background: #04070b; border: 1px solid var(--line); border-radius: 6px; color: var(--text); padding: 7px 10px; font: inherit; outline: none; min-width: 0; }
  .pwrow input:focus { border-color: var(--green); }
  .pv-lock { padding: 28px 20px; text-align: center; width: 100%; }
  .pv-lock .big { color: var(--green); font-size: 16px; margin-bottom: 6px; }
  .pv-lock .small { color: var(--muted); font-size: 12px; margin-bottom: 16px; }
  .pv-lock input { background: #04070b; border: 1px solid var(--line); border-radius: 6px; color: var(--text); padding: 9px 12px; font: inherit; outline: none; width: min(280px, 80%); text-align: center; }
  .pv-lock input:focus { border-color: var(--green); }
  .pv-lock .err { color: var(--red); font-size: 12px; min-height: 18px; margin-top: 10px; }
  ${PREVIEW_CSS}
  @media (max-width: 640px) {
    .card { flex-wrap: wrap; }
    .actions { width: 100%; }
    .actions .btn { flex: 1; }
    h1 { font-size: 24px; }
    .term-body { padding: 18px 14px 6px; }
  }
</style>
</head>
<body>
<div class="wrap">
  <div class="term">
    <div class="term-bar">
      <span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
      <span class="term-title">guest@fileshare: ~/share — bash</span>
      ${adminPwHash ? `<form method="post" action="/logout" style="margin-left:auto"><button class="btn" type="submit">退出登录</button></form>` : ""}
    </div>
    <div class="term-body">
      <div class="prompt"><span class="user">guest@fileshare</span>:<span class="path">~/share</span>$ ./fileshare --serve</div>
      <h1>文件分享站<span class="en">FILESHARE</span><span class="cursor"></span></h1>
      <div class="tagline">// 上传文件生成分享链接，别人点开就能下载</div>

      <div class="usage">
        <div class="usage-top"><span>[STORAGE] 桶存储</span><span>已用 <b>${fmtSize(total)}</b> · 共 ${files.length} 个文件</span></div>
        <div class="ascii">[${asciiBar}]</div>
      </div>

      <div id="drop">
        <div class="icon">
          <svg viewBox="0 0 24 24" fill="none" stroke="#00ff9d" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242"/><path d="M12 12v9"/><path d="m16 16-4-4-4 4"/></svg>
        </div>
        <div class="big">[+] 把文件拖到这里，或点击选择文件</div>
        <div class="small">支持任意类型 · 单个文件上限 1GB（建议 100MB 以内，传得更快更稳）· 上传后自动生成分享链接</div>
        <input id="file" type="file" style="display:none">
      </div>

      <div class="urlrow">
        <div class="urlrow-label">[LINK] 链接转存 — 粘贴下载链接，服务器替你下载并存入网盘</div>
        <div class="urlrow-form">
          <input id="url-input" type="url" placeholder="https://example.com/file.zip" autocomplete="off" spellcheck="false">
          <input id="url-name" type="text" placeholder="文件名（可选）" autocomplete="off">
          <button id="url-btn" class="btn primary" type="button" onclick="fetchUrl()">转存到网盘</button>
        </div>
        <div class="urlrow-hint">// 支持 http/https 直链 · 文件名留空则自动识别 · 单个文件上限 1GB</div>
      </div>
      <div id="fprogress">
        <div class="fhead"><div class="pname" id="fpname"></div><button id="url-cancel" class="btn" type="button" onclick="cancelFetchUrl()">取消</button></div>
        <div id="fpfill-wrap"><div id="fpfill"></div></div>
      </div>

      <div class="pwrow">
        <span>[ADMIN] 网站登录密码</span>
        <form method="post" action="/set-password" style="display:flex;gap:8px;flex:1;min-width:0">
          ${adminPwHash ? `<input name="old" type="password" placeholder="当前密码">` : ""}
          <input name="new" type="password" placeholder="${adminPwHash ? "新密码（留空 = 取消登录密码）" : "设置后打开首页要先登录，部署完先自己设好"}">
          <button class="btn" type="submit">${adminPwHash ? "修改" : "设置"}</button>
        </form>
      </div>
      ${pwErr ? `<div class="pwrow" style="color:var(--red)">[ERROR] 当前密码不对，没改成</div>` : ""}

      <div id="progress">
        <div class="pname" id="pname"></div>
        <div id="pfill-wrap"><div id="pfill"></div></div>
      </div>

      ${files.length === 0 ? `
      <div class="empty">
        <div class="big">[ EMPTY ]</div>
        <div>还没有文件，先上传一个试试</div>
      </div>` : `
      <div class="list-title">ls ./files — 共 ${files.length} 个文件</div>
      ${cards}`}

      <footer>// 知道链接的人都能上传和下载，别把网址到处公开<br>// 免费档每月下载流量 10GB，超了当月暂停、下月恢复</footer>
    </div>
  </div>
</div>
<div id="toast"></div>
<div id="preview" class="pv-overlay" style="display:none">
  <div class="pv-win">
    <div class="term-bar">
      <span class="dot r"></span><span class="dot y"></span><span class="dot g"></span>
      <span class="term-title" id="pv-title">preview</span>
      <button class="pv-close" onclick="closePreview()" title="关闭">×</button>
    </div>
    <div class="pv-body" id="pv-body"></div>
  </div>
</div>
<script>${PREVIEW_JS}</script>
<script>
  const drop = document.getElementById('drop');
  const input = document.getElementById('file');
  const toast = document.getElementById('toast');
  const progress = document.getElementById('progress');
  const pname = document.getElementById('pname');
  const pfill = document.getElementById('pfill');
  let toastTimer;
  function showToast(text) {
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
  }
  drop.addEventListener('click', () => input.click());
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) upload(e.dataTransfer.files[0]); });
  input.addEventListener('change', () => { if (input.files[0]) upload(input.files[0]); });
  async function upload(file) {
    if (file.size > 1024 * 1024 * 1024) { showToast('[ERROR] 文件超过 1GB 上限，换个小一点的'); return; }
    if (file.size > 100 * 1024 * 1024) showToast('[WARN] 文件较大，上传可能较慢，请耐心等待');
    progress.style.display = 'block';
    pname.textContent = '> uploading ' + file.name + ' …';
    pfill.style.width = '0%';
    try {
      // 直传桶：先向服务器要临时通行证，再把文件直接传进桶，绕开平台 60 秒限制
      const r = await fetch('/upload-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: file.name, type: file.type, size: file.size }) });
      if (!r.ok) throw new Error('url');
      const { id, url } = await r.json();
      await putDirect(url, file);
      const c = await fetch('/complete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, name: file.name, type: file.type, size: file.size }) });
      if (!c.ok) throw new Error('complete');
      progress.style.display = 'none';
      showToast('[OK] 上传成功');
      setTimeout(() => location.reload(), 500);
    } catch (e) {
      // 直传不行（比如桶不允许浏览器直传）就走服务器转发
      uploadViaServer(file);
    }
  }
  function putDirect(url, file) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) pfill.style.width = Math.round(e.loaded / e.total * 100) + '%';
      };
      xhr.onload = () => { if (xhr.status >= 200 && xhr.status < 300) resolve(); else reject(new Error('put')); };
      xhr.onerror = () => reject(new Error('put'));
      xhr.send(file);
    });
  }
  function uploadViaServer(file) {
    pfill.style.width = '0%';
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/upload');
    xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name));
    xhr.setRequestHeader('x-file-type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) pfill.style.width = Math.round(e.loaded / e.total * 100) + '%';
    };
    xhr.onload = () => {
      progress.style.display = 'none';
      if (xhr.status === 200) {
        showToast('[OK] 上传成功');
        setTimeout(() => location.reload(), 500);
      } else {
        let msg = '[ERROR] 上传失败';
        try { msg = '[ERROR] ' + (JSON.parse(xhr.responseText).error || '上传失败'); } catch {}
        showToast(msg);
      }
    };
    xhr.onerror = () => { progress.style.display = 'none'; showToast('[ERROR] 上传失败，检查网络后重试'); };
    xhr.send(file);
  }
  function copyLink(id) {
    const url = location.origin + '/f/' + id;
    navigator.clipboard.writeText(url).then(() => showToast('[OK] 链接已复制，发给别人就能下载'));
  }
  function copyDirectLink(id) {
    const url = location.origin + '/f/' + id + '?dl=1';
    navigator.clipboard.writeText(url).then(() => showToast('[OK] 直链已复制，点开直接下载'));
  }
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  const urlInput = document.getElementById('url-input');
  const urlName = document.getElementById('url-name');
  const urlBtn = document.getElementById('url-btn');
  const fprogress = document.getElementById('fprogress');
  const fpname = document.getElementById('fpname');
  const fpfill = document.getElementById('fpfill');
  let urlAbort = null;
  function cancelFetchUrl() {
    if (urlAbort) urlAbort.abort();
  }
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') fetchUrl(); });
  urlName.addEventListener('keydown', (e) => { if (e.key === 'Enter') fetchUrl(); });
  async function fetchUrl() {
    if (urlBtn.disabled) return;
    const link = urlInput.value.trim();
    if (!link) { showToast('[ERROR] 先粘贴一个下载链接'); urlInput.focus(); return; }
    const lowerLink = link.toLowerCase();
    if (!lowerLink.startsWith('http://') && !lowerLink.startsWith('https://')) { showToast('[ERROR] 链接要以 http:// 或 https:// 开头'); return; }
    const customName = urlName.value.trim();
    urlBtn.disabled = true;
    fprogress.style.display = 'block';
    fpfill.style.width = '0%';
    fpname.textContent = '> 正在连接 ' + link + ' …';
    const ac = new AbortController();
    urlAbort = ac;
    let curName = '';
    let finished = false;
    let reader = null;
    try {
      const r = await fetch('/fetch-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: link, name: customName }), signal: ac.signal });
      if (!r.ok || !r.body) {
        let msg = '转存失败';
        try { msg = (await r.json()).error || msg; } catch {}
        throw new Error(msg);
      }
      reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.type === 'start') {
            curName = ev.name || '';
            fpname.textContent = '> 正在下载 ' + curName + (ev.total > 0 ? '（' + fmtSize(ev.total) + '）' : '') + ' …';
          } else if (ev.type === 'progress') {
            if (ev.total > 0) {
              const pct = Math.min(100, Math.round(ev.loaded / ev.total * 100));
              fpfill.style.width = pct + '%';
              fpname.textContent = '> 正在下载 ' + curName + ' … ' + fmtSize(ev.loaded) + ' / ' + fmtSize(ev.total) + '（' + pct + '%）';
            } else {
              fpname.textContent = '> 正在下载 ' + curName + ' … 已接收 ' + fmtSize(ev.loaded);
            }
          } else if (ev.type === 'done') {
            finished = true;
            urlAbort = null;
            fpfill.style.width = '100%';
            fpname.textContent = '> 转存完成 ' + ev.name + '（' + fmtSize(ev.size) + '），正在刷新列表…';
            showToast('[OK] 转存成功：' + ev.name);
            setTimeout(() => location.reload(), 600);
          } else if (ev.type === 'error') {
            throw new Error(ev.error || '转存失败');
          }
        }
      }
      if (!finished) throw new Error('连接中断，转存没完成');
    } catch (e) {
      fprogress.style.display = 'none';
      urlBtn.disabled = false;
      urlAbort = null;
      if (reader) { try { reader.cancel(); } catch {} }
      if (e && e.name === 'AbortError') showToast('[OK] 已取消转存');
      else showToast('[ERROR] ' + (e && e.message ? e.message : '转存失败'));
    }
  }
  function togglePw(id) {
    const el = document.getElementById('pw-' + id);
    el.style.display = el.style.display === 'none' ? 'inline' : 'none';
  }
  async function setFilePassword(id, has) {
    const pw = prompt(has ? '输入新密码（留空 = 取消密码）：' : '给这个文件设置分享密码：');
    if (pw === null) return;
    const r = await fetch('/set-file-password/' + id, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw }) });
    if (r.ok) { showToast('[OK] 密码已更新'); setTimeout(() => location.reload(), 500); }
    else showToast('[ERROR] 设置失败');
  }
  function preview(id) {
    const card = document.querySelector('[data-id="' + id + '"]');
    document.getElementById('pv-title').textContent = card ? card.querySelector('.fname').textContent : 'preview';
    document.getElementById('preview').style.display = 'flex';
    // 有密码的文件：先输密码，解锁后才能预览
    if (card && card.dataset.locked === '1') {
      const body = document.getElementById('pv-body');
      body.innerHTML = '<div class="pv-lock"><div class="big">[LOCKED] 这个文件有密码</div><div class="small">输入分享密码后按回车</div><input id="pv-pw" type="password" placeholder="分享密码"><div class="err" id="pv-err"></div></div>';
      const input = document.getElementById('pv-pw');
      input.focus();
      input.addEventListener('keydown', async (e) => {
        if (e.key !== 'Enter') return;
        const r = await fetch('/unlock/' + id, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: input.value }) });
        if (r.ok) loadPreview(id);
        else document.getElementById('pv-err').textContent = '[ERROR] 密码不对，再试一次';
      });
      return;
    }
    loadPreview(id);
  }
  function loadPreview(id) {
    const card = document.querySelector('[data-id="' + id + '"]');
    const body = document.getElementById('pv-body');
    renderPreview(body, card.dataset.name, card.dataset.kind, '/view/' + id, Number(card.dataset.size));
  }
  function closePreview() {
    document.getElementById('preview').style.display = 'none';
    document.getElementById('pv-body').innerHTML = '';
  }
  document.getElementById('preview').addEventListener('click', (e) => { if (e.target.id === 'preview') closePreview(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePreview(); });
</script>
</body>
</html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function handleUpload(req: Request): Promise<Response> {
  // 前端把文件本身作为请求体发过来，文件名/类型放在请求头里。
  // 服务端把收到的内容流式转发到桶存储（预签名直传），不把整个文件读进内存，
  // 大文件也不会撑爆实例；转发时顺便数一下字节数，超上限就中断。
  const rawName = req.headers.get("x-file-name");
  if (!rawName || !req.body) {
    return Response.json({ error: "没有收到文件" }, { status: 400 });
  }
  const name = decodeURIComponent(rawName);
  const mime = mimeFor(name, req.headers.get("x-file-type") || "");
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > MAX_FILE_SIZE) {
    return Response.json({ error: "文件超过 1GB 上限" }, { status: 413 });
  }
  const id = newId();
  let size = 0;
  let tooLarge = false;
  const counter = new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > MAX_FILE_SIZE) {
        tooLarge = true;
        throw new Error("too-large");
      }
      controller.enqueue(chunk);
    },
  });
  try {
    const putUrl = s3.presign(id, { method: "PUT", expiresIn: 3600 });
    const res = await fetch(putUrl, {
      method: "PUT",
      body: req.body.pipeThrough(counter),
      // 带上文件大小：有些存储端点不接受分块传输，会直接断开连接
      headers: declared > 0 ? { "content-length": String(declared) } : undefined,
      // @ts-ignore 流式请求体需要 duplex
      duplex: "half",
    });
    if (!res.ok) throw new Error("bucket PUT failed: " + res.status);
  } catch (e) {
    try { await s3.delete(id); } catch {}
    if (tooLarge) return Response.json({ error: "文件超过 1GB 上限" }, { status: 413 });
    throw e;
  }
  // 存完确认一次真的在桶里，避免悄悄丢文件
  if (!(await s3.file(id).exists())) {
    return Response.json({ error: "文件保存失败，请重试" }, { status: 500 });
  }
  await dbQuery((conn) => conn`
    INSERT INTO file_meta (id, name, mime, size)
    VALUES (${id}, ${name}, ${mime}, ${size})
  `);
  return Response.json({ id, url: "/f/" + id });
}

// 直传桶：浏览器先向服务器要一张临时通行证（预签名链接），然后把文件直接传进桶，
// 不经过服务器转发，绕开平台「60 秒内必须开始返回」的限制，大文件也能慢慢传完。
async function handleUploadUrl(req: Request): Promise<Response> {
  const body = (await req.json()) as { name?: string; type?: string; size?: number };
  const name = (body.name ?? "").trim();
  const size = Number(body.size ?? 0);
  if (!name || !(size > 0)) return Response.json({ error: "缺少文件信息" }, { status: 400 });
  if (size > MAX_FILE_SIZE) return Response.json({ error: `文件太大了，单个文件上限 ${fmtSize(MAX_FILE_SIZE)}` }, { status: 413 });
  const id = newId();
  const url = s3.presign(id, { method: "PUT", expiresIn: 3600 });
  return Response.json({ id, url });
}

// 直传完成后浏览器回来登记：确认文件真的在桶里，再把信息写进数据库
async function handleComplete(req: Request): Promise<Response> {
  const body = (await req.json()) as { id?: string; name?: string; type?: string; size?: number };
  const id = (body.id ?? "").trim();
  const name = (body.name ?? "").trim();
  if (!id || !name) return Response.json({ error: "缺少文件信息" }, { status: 400 });
  const obj = s3.file(id);
  if (!(await obj.exists())) return Response.json({ error: "文件还没传完" }, { status: 400 });
  const size = obj.size > 0 ? obj.size : Number(body.size ?? 0);
  await dbQuery((conn) => conn`INSERT INTO file_meta (id, name, mime, size) VALUES (${id}, ${name}, ${mimeFor(name, body.type || "")}, ${size})`);
  return Response.json({ id, url: `/f/${id}` });
}

// 链接转存：服务器把远程链接的文件流式下载进桶存储。进度用 NDJSON 实时推给浏览器，
// 响应头立刻返回（不卡平台「60 秒内必须开始返回」的限制）；完成后登记到数据库，
// 中途失败或被取消就把桶里的半截文件删掉。
async function handleFetchUrl(req: Request): Promise<Response> {
  const body = (await req.json().catch(() => ({}))) as { url?: string; name?: string };
  const rawUrl = (body.url ?? "").trim();
  if (!rawUrl) return Response.json({ error: "先粘贴一个下载链接" }, { status: 400 });
  try {
    await assertUrlAllowed(rawUrl, ALLOW_PRIVATE_FETCH);
  } catch (e) {
    return Response.json({ error: e instanceof RemoteError ? e.message : "链接不对" }, { status: 400 });
  }
  if (activeFetches >= MAX_ACTIVE_FETCHES) return Response.json({ error: "同时转存的任务太多，等前面的完成再试" }, { status: 429 });
  const customName = (body.name ?? "").trim();
  const id = newId();
  const putUrl = s3.presign(id, { method: "PUT", expiresIn: 3600 });
  activeFetches++;
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = startFetchJob({
      url: rawUrl,
      name: customName,
      id,
      putUrl,
      maxSize: MAX_FILE_SIZE,
      allowPrivate: ALLOW_PRIVATE_FETCH,
      exists: () => s3.file(id).exists(),
      save: async (f) => {
        await dbQuery((conn) => conn`INSERT INTO file_meta (id, name, mime, size) VALUES (${f.id}, ${f.name}, ${f.mime}, ${f.size})`);
      },
      remove: () => s3.delete(id),
      onDone: () => { activeFetches--; },
      onLog: (err) => console.error("fetch-url failed:", err),
    });
  } catch (e) {
    activeFetches--;
    throw e;
  }
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

// 数据库暂时连不上（多半是实例刚从休眠恢复、旧连接失效正在重连）时的提示页，比干等 60 秒 504 强
function renderDbUnavailablePage(): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>请稍后重试 · 文件分享站</title>
<style>
  body { margin:0; min-height:100vh; background:#04070b; color:#c8f7e3; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; }
  .win { width:min(460px,100%); background:#08131a; border:1px solid #123527; border-radius:10px; overflow:hidden; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .bar { display:flex; align-items:center; gap:7px; padding:10px 14px; border-bottom:1px solid #123527; font-size:12px; color:#7fae9c; }
  .dot { width:11px; height:11px; border-radius:50%; } .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .body { padding:26px 22px 30px; text-align:center; }
  .big { color:#00ff9d; font-size:17px; margin-bottom:8px; }
  .sub { color:#7fae9c; font-size:12.5px; line-height:1.8; margin-bottom:20px; }
  a.btn { display:inline-block; background:#00ff9d; color:#04140c; text-decoration:none; border-radius:6px; padding:10px 26px; font-weight:700; }
</style>
</head>
<body>
<div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span>guest@fileshare: ~/share — bash</span></div>
  <div class="body">
    <div class="big">[BUSY] 数据库正在唤醒</div>
    <div class="sub">站点刚从空闲中恢复，数据库连接还没就绪。<br>稍等几秒，点下面按钮重试一下就好。</div>
    <a class="btn" href="/">刷新重试</a>
  </div>
</div>
</body>
</html>`;
  return new Response(html, {
    status: 503,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "3" },
  });
}

// 网站登录页：设了登录密码后，没登录的人打开首页先看到这个
function renderLoginPage(wrong = false, busy = false): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 · 文件分享站</title>
<style>
  body { margin:0; min-height:100vh; background:#04070b; color:#c8f7e3; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; }
  .win { width:min(460px,100%); background:#08131a; border:1px solid #123527; border-radius:10px; overflow:hidden; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .bar { display:flex; align-items:center; gap:7px; padding:10px 14px; border-bottom:1px solid #123527; font-size:12px; color:#7fae9c; }
  .dot { width:11px; height:11px; border-radius:50%; } .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .body { padding:26px 22px 30px; text-align:center; }
  .big { color:#00ff9d; font-size:17px; margin-bottom:8px; }
  .sub { color:#7fae9c; font-size:12.5px; margin-bottom:20px; }
  input { width:100%; box-sizing:border-box; background:#04070b; border:1px solid #123527; border-radius:6px; color:#c8f7e3; padding:11px 12px; font:inherit; text-align:center; outline:none; }
  input:focus { border-color:#00ff9d; }
  button { margin-top:14px; width:100%; background:#00ff9d; color:#04140c; border:0; border-radius:6px; padding:11px; font:inherit; font-weight:700; cursor:pointer; }
  .err { color:#ff6b6b; font-size:12px; margin-top:12px; min-height:16px; }
</style>
</head>
<body>
<div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span>guest@fileshare: ~/share — bash</span></div>
  <div class="body">
    <div class="big">[LOGIN] 文件分享站</div>
    <div class="sub">输入登录密码后才能管理文件</div>
    <form method="post" action="/login">
      <input type="password" name="password" placeholder="登录密码" autofocus>
      <button type="submit">登录</button>
    </form>
    <div class="err">${busy ? "[BUSY] 数据库正在唤醒，请稍等几秒再登录" : wrong ? "[ERROR] 密码不对，再试一次" : ""}</div>
  </div>
</div>
</body>
</html>`;
  return new Response(html, { status: busy ? 503 : 200, headers: { "content-type": "text/html; charset=utf-8" } });
}

async function handleLogin(req: Request): Promise<Response> {
  const form = await req.formData().catch(() => null);
  const pw = String(form?.get("password") ?? "");
  if (!adminPwLoaded) {
    try {
      await loadAdminPw();
    } catch {
      return renderLoginPage(false, true);
    }
  }
  if (!adminPwHash || hashPassword(pw) !== adminPwHash) return renderLoginPage(true);
  return new Response(null, {
    status: 303,
    headers: { location: "/", "set-cookie": `fs_admin=${adminToken()}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax` },
  });
}

// 设置/修改网站登录密码：没设过就直接设（部署完先自己打开设好）；设过要先输对旧密码；新密码留空 = 取消
async function handleSetPassword(req: Request): Promise<Response> {
  if (!adminPwLoaded) await loadAdminPw();
  if (adminPwHash && !(await isAuthed(req))) return Response.json({ error: "需要先登录" }, { status: 401 });
  const form = await req.formData().catch(() => null);
  const oldPw = String(form?.get("old") ?? "");
  const newPw = String(form?.get("new") ?? "");
  if (adminPwHash && hashPassword(oldPw) !== adminPwHash) {
    return Response.redirect(new URL("/?pwerr=1", req.url), 303);
  }
  if (newPw) {
    adminPwHash = hashPassword(newPw);
    await dbQuery((conn) => conn`INSERT INTO site_config (key, value) VALUES ('admin_password', ${adminPwHash}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    return new Response(null, {
      status: 303,
      headers: { location: "/", "set-cookie": `fs_admin=${adminToken()}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax` },
    });
  }
  adminPwHash = null;
  await dbQuery((conn) => conn`DELETE FROM site_config WHERE key = 'admin_password'`);
  return Response.redirect(new URL("/", req.url), 303);
}

function handleLogout(): Response {
  return new Response(null, {
    status: 303,
    headers: { location: "/", "set-cookie": "fs_admin=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax" },
  });
}

// 有密码的文件，打开链接先看到这个输密码的页面
function renderPasswordPage(id: string, name: string, wrong = false): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需要密码 · 文件分享站</title>
<style>
  body { margin:0; min-height:100vh; background:#04070b; color:#c8f7e3; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; }
  .win { width:min(460px,100%); background:#08131a; border:1px solid #123527; border-radius:10px; overflow:hidden; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .bar { display:flex; align-items:center; gap:7px; padding:10px 14px; border-bottom:1px solid #123527; font-size:12px; color:#7fae9c; }
  .dot { width:11px; height:11px; border-radius:50%; } .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .body { padding:26px 22px 30px; text-align:center; }
  .big { color:#00ff9d; font-size:17px; margin-bottom:8px; }
  .fname { color:#7fae9c; font-size:12.5px; word-break:break-all; margin-bottom:20px; }
  input { width:100%; box-sizing:border-box; background:#04070b; border:1px solid #123527; border-radius:6px; color:#c8f7e3; padding:11px 12px; font:inherit; text-align:center; outline:none; }
  input:focus { border-color:#00ff9d; }
  button { margin-top:14px; width:100%; background:#00ff9d; color:#04140c; border:0; border-radius:6px; padding:11px; font:inherit; font-weight:700; cursor:pointer; }
  .err { color:#ff6b6b; font-size:12px; margin-top:12px; min-height:16px; }
</style>
</head>
<body>
<div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span>guest@fileshare: ~/share — bash</span></div>
  <div class="body">
    <div class="big">[LOCKED] 这个文件有密码</div>
    <div class="fname">${esc(name)}</div>
    <form method="post" action="/unlock/${id}">
      <input type="password" name="password" placeholder="输入分享密码" autofocus>
      <button type="submit">解锁下载</button>
    </form>
    <div class="err">${wrong ? "[ERROR] 密码不对，再试一次" : ""}</div>
  </div>
</div>
</body>
</html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

// 给某个文件设/改/取消分享密码（在文件卡片上操作；存明文，方便点小眼睛查看，忘了也能找回来）
async function handleSetFilePassword(id: string, req: Request): Promise<Response> {
  if (!(await isAuthed(req))) return Response.json({ error: "需要先登录" }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as { password?: string };
  const pw = (body.password ?? "").trim();
  const rows = (await dbQuery((conn) => conn`UPDATE file_meta SET password = ${pw || null} WHERE id = ${id} RETURNING id`)) as { id: string }[];
  if (rows.length === 0) return Response.json({ error: "文件不存在" }, { status: 404 });
  return Response.json({ ok: true });
}

// 输对密码后给浏览器发一张通行证（cookie），之后下载/预览就不再拦
async function handleUnlock(id: string, req: Request): Promise<Response> {
  const rows = (await dbQuery((conn) => conn`SELECT name, password FROM file_meta WHERE id = ${id}`)) as { name: string; password: string | null }[];
  if (rows.length === 0) return new Response("文件不存在", { status: 404 });
  const f = rows[0]!;
  const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
  let pw = "";
  if (isJson) {
    const body = (await req.json().catch(() => ({}))) as { password?: string };
    pw = body.password ?? "";
  } else {
    const form = await req.formData().catch(() => null);
    pw = String(form?.get("password") ?? "");
  }
  // 新密码存明文直接比；旧版存的是哈希，也认（老文件不用重传）
  if (!f.password || (pw !== f.password && hashPassword(pw) !== f.password)) {
    if (isJson) return Response.json({ error: "密码不对" }, { status: 401 });
    return renderPasswordPage(id, f.name, true);
  }
  const cookie = `fs_unlock_${id}=${unlockToken(id, f.password)}; HttpOnly; Path=/; Max-Age=86400; SameSite=Lax`;
  if (isJson) return Response.json({ ok: true }, { headers: { "set-cookie": cookie } });
  return new Response(null, { status: 303, headers: { location: `/f/${id}`, "set-cookie": cookie } });
}

// 分享链接打开的页面：先预览，再决定要不要下载（带 ?dl=1 才是直接下载）
function renderSharePage(id: string, f: { name: string; mime: string; size: number; created_at: string }): Response {
  const k = fileKind(f.name);
  const pkind = previewKind(f.name, f.mime);
  const canPreview = pkind !== "none";
  const previewHtml = canPreview
    ? `<div id="pv" style="width:100%"></div>`
    : `<div class="noprev"><div class="tag ${k.cls}">[${k.tag}]</div><div>这个文件不能在线预览，点下面按钮下载</div></div>`;
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(f.name)} · 文件分享站</title>
<style>
  body { margin:0; min-height:100vh; background:#04070b; color:#c8f7e3; font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; display:flex; align-items:center; justify-content:center; padding:18px; box-sizing:border-box; }
  .win { width:min(880px,100%); background:#08131a; border:1px solid #123527; border-radius:10px; overflow:hidden; box-shadow:0 24px 60px rgba(0,0,0,.6); }
  .bar { display:flex; align-items:center; gap:7px; padding:10px 14px; border-bottom:1px solid #123527; font-size:12px; color:#7fae9c; }
  .dot { width:11px; height:11px; border-radius:50%; } .r{background:#ff5f57}.y{background:#febc2e}.g{background:#28c840}
  .body { padding:20px 22px 24px; }
  .fname { color:#00ff9d; font-size:16px; word-break:break-all; margin-bottom:6px; }
  .fsub { color:#7fae9c; font-size:12px; margin-bottom:16px; }
  .prev { background:#04070b; border:1px solid #123527; border-radius:8px; overflow:hidden; display:flex; align-items:center; justify-content:center; min-height:160px; }
  .prev img { max-width:100%; max-height:70vh; display:block; }
  .prev video { width:100%; max-height:70vh; display:block; background:#000; }
  .prev audio { width:92%; margin:24px 0; }
  .prev iframe { width:100%; height:68vh; border:0; background:#fff; }
  .prev pre { width:100%; max-height:68vh; overflow:auto; padding:14px 16px; font-size:12.5px; line-height:1.6; white-space:pre-wrap; word-break:break-word; text-align:left; box-sizing:border-box; }
  .noprev { text-align:center; color:#7fae9c; font-size:13px; padding:30px 16px; }
  .noprev .tag { display:inline-block; border:1px solid #123527; border-radius:6px; padding:6px 10px; color:#00ff9d; margin-bottom:12px; }
  .dl { display:block; margin-top:16px; background:#00ff9d; color:#04140c; text-align:center; text-decoration:none; border-radius:6px; padding:12px; font-weight:700; }
  .foot { text-align:center; color:#5b7d6f; font-size:11px; margin-top:14px; }
  ${PREVIEW_CSS}
</style>
</head>
<body>
<div class="win">
  <div class="bar"><span class="dot r"></span><span class="dot y"></span><span class="dot g"></span><span>guest@fileshare: ~/share — bash</span></div>
  <div class="body">
    <div class="fname">${esc(f.name)}</div>
    <div class="fsub">${fmtSize(Number(f.size))} · ${new Date(f.created_at).toLocaleString("zh-CN", { hour12: false })}</div>
    <div class="prev">${previewHtml}</div>
    <a class="dl" href="/f/${id}?dl=1">[↓] 下载文件</a>
    ${canPreview ? `<script>${PREVIEW_JS}</script><script>renderPreview(document.getElementById('pv'), ${JSON.stringify(f.name)}, ${JSON.stringify(pkind)}, '/view/${id}', ${Number(f.size)});</script>` : ""}
    <div class="foot">// 由文件分享站提供 · 知道链接的人都能打开</div>
  </div>
</div>
</body>
</html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function handleDownload(id: string, req: Request, inline: boolean): Promise<Response> {
  const rows = (await dbQuery((conn) => conn`SELECT name, mime, size, created_at, password FROM file_meta WHERE id = ${id}`)) as {
    name: string;
    mime: string;
    size: number;
    created_at: string;
    password: string | null;
  }[];
  if (rows.length === 0) return new Response("文件不存在", { status: 404 });
  const f = rows[0]!;
  // 有密码的文件：先看浏览器有没有解锁通行证，没有就先让输密码
  if (f.password) {
    const cookie = req.headers.get("cookie") ?? "";
    const token = cookie.match(new RegExp(`fs_unlock_${id}=([a-f0-9]+)`))?.[1];
    if (token !== unlockToken(id, f.password)) {
      if (inline) return new Response("需要密码", { status: 401 });
      return renderPasswordPage(id, f.name);
    }
  }
  // 分享链接（/f/ 不带 dl）打开的是预览页；带 ?dl=1 或 /view/ 才真正传文件
  if (!inline && !new URL(req.url).searchParams.has("dl")) return renderSharePage(id, f);
  const total = Number(f.size);
  const contentType = mimeFor(f.name, f.mime);
  // 下载（?dl=1）和视频/音频预览直达桶：服务器只校验密码（上面已做），
  // 然后把浏览器转到桶存储的临时地址（1 小时过期），文件不再经服务器转发，
  // 下载弹窗更快、视频拖进度条和缓冲也少绕一圈。文档等其他预览仍走下面的服务器转发。
  const pkind = previewKind(f.name, f.mime);
  if (!inline || pkind === "video" || pkind === "audio") {
    const url = s3.file(id).presign({
      method: "GET",
      expiresIn: 3600,
      type: contentType,
      contentDisposition: `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
    });
    return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store" } });
  }
  const obj = s3.file(id);
  if (!(await obj.exists())) return new Response("文件不存在", { status: 404 });
  const sandboxHeaders: Record<string, string> = inline && needsSandbox(f.name, contentType)
    ? { "content-security-policy": "sandbox", "x-content-type-options": "nosniff" }
    : {};
  // /f/ 是下载（attachment），/view/ 是预览（inline，浏览器直接打开）
  const disposition = `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`;
  // 视频预览要能拖进度条，浏览器会发 Range 请求，只返回请求的那一段
  const range = req.headers.get("range");
  const m = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (m && total > 0) {
    let start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : total - 1;
    if (m[1] === "" && m[2]) {
      start = Math.max(0, total - Number(m[2]));
      end = total - 1;
    }
    end = Math.min(end, total - 1);
    if (start > end || start >= total) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
    }
    return new Response(obj.slice(start, end + 1).stream(), {
      status: 206,
      headers: {
        "content-type": contentType,
      ...sandboxHeaders,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${total}`,
        "accept-ranges": "bytes",
        "content-disposition": disposition,
      },
    });
  }
  // 流式下载：边从桶里读边发给浏览器，大文件不占内存
  return new Response(obj.stream(), {
    headers: {
      "content-type": contentType,
      ...sandboxHeaders,
      "content-length": String(total),
      "accept-ranges": "bytes",
      "content-disposition": disposition,
    },
  });
}

Bun.serve({
  port: service.port(),
  hostname: "0.0.0.0",
  // 免费档闲置后数据库会休眠，首次查询可能要等十几秒唤醒，
  // 默认 10 秒超时会把请求掐掉（线上 502 的原因），放宽到 120 秒。
  idleTimeout: 120,
  // Bun 默认只接受 128MB 以内的请求体，放宽到 1GB 上限
  maxRequestBodySize: MAX_FILE_SIZE + 1024 * 1024,
  async fetch(req) {
    const url = new URL(req.url);
    try {
      // 登录/退出/设密码不设防（设密码时函数内部会校验旧密码）；分享链接（/f/、/view/、/unlock/）也不设防，别人点开就能看
      if (req.method === "GET" && url.pathname.startsWith("/preview-lib/")) {
        const lib = PREVIEW_LIBS[url.pathname.slice(13)];
        if (!lib) return new Response("Not Found", { status: 404 });
        return new Response(lib, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400" } });
      }
      if (req.method === "POST" && url.pathname === "/login") return await handleLogin(req);
      if (req.method === "POST" && url.pathname === "/logout") return handleLogout();
      if (req.method === "POST" && url.pathname === "/set-password") return await handleSetPassword(req);
      // 管理区（首页、上传、删除）要先登录；没设登录密码时 isAuthed 直接放行
      if (req.method === "GET" && url.pathname === "/") return (await isAuthed(req)) ? await renderHome(url) : renderLoginPage();
      if (req.method === "POST" && url.pathname === "/upload") return (await isAuthed(req)) ? await handleUpload(req) : Response.json({ error: "需要先登录" }, { status: 401 });
      if (req.method === "POST" && url.pathname === "/upload-url") return (await isAuthed(req)) ? await handleUploadUrl(req) : Response.json({ error: "需要先登录" }, { status: 401 });
      if (req.method === "POST" && url.pathname === "/complete") return (await isAuthed(req)) ? await handleComplete(req) : Response.json({ error: "需要先登录" }, { status: 401 });
      if (req.method === "POST" && url.pathname === "/fetch-url") return (await isAuthed(req)) ? await handleFetchUrl(req) : Response.json({ error: "需要先登录" }, { status: 401 });
      if (req.method === "POST" && url.pathname.startsWith("/set-file-password/")) return await handleSetFilePassword(url.pathname.slice(19), req);
      if (req.method === "POST" && url.pathname.startsWith("/unlock/")) return await handleUnlock(url.pathname.slice(8), req);
      if (req.method === "GET" && url.pathname.startsWith("/f/")) return await handleDownload(url.pathname.slice(3), req, false);
      if (req.method === "GET" && url.pathname.startsWith("/view/")) return await handleDownload(url.pathname.slice(6), req, true);
      if (req.method === "POST" && url.pathname.startsWith("/delete/")) {
        if (!(await isAuthed(req))) return Response.json({ error: "需要先登录" }, { status: 401 });
        const id = url.pathname.slice(8);
        await dbQuery((conn) => conn`DELETE FROM file_meta WHERE id = ${id}`);
        await s3.delete(id);
        return Response.redirect(new URL("/", req.url), 303);
      }
      return new Response("Not Found", { status: 404 });
    } catch (e) {
      console.error(e);
      if (e instanceof DbUnavailableError) return renderDbUnavailablePage();
      return new Response("服务器出错了，稍后再试", { status: 500 });
    }
  },
});

console.log("文件分享站已启动，端口 " + service.port());
