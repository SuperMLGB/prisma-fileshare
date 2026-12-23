// 在线预览：浏览器端解析 Office/ZIP/EPUB 等文件，服务器只负责发文件和预览库。
// 预览库以文本形式打包进 dist/server.mjs，按需从 /preview-lib/ 加载，不依赖境外 CDN。
// @ts-ignore
import jszipJs from "../node_modules/jszip/dist/jszip.min.js" with { type: "text" };
// @ts-ignore
import mammothJs from "../node_modules/mammoth/mammoth.browser.min.js" with { type: "text" };
// @ts-ignore
import xlsxJs from "../node_modules/xlsx/dist/xlsx.full.min.js" with { type: "text" };
// @ts-ignore
import markedJs from "../node_modules/marked/lib/marked.umd.js" with { type: "text" };
// @ts-ignore
import purifyJs from "../node_modules/dompurify/dist/purify.min.js" with { type: "text" };
// @ts-ignore
import epubJs from "../node_modules/epubjs/dist/epub.min.js" with { type: "text" };
// @ts-ignore
import heicJs from "../node_modules/heic2any/dist/heic2any.min.js" with { type: "text" };
// @ts-ignore
import utifJs from "../node_modules/utif/UTIF.js" with { type: "text" };
// @ts-ignore
import webtorrentJs from "../node_modules/webtorrent/webtorrent.min.js" with { type: "text" };

export const PREVIEW_LIBS: Record<string, string> = {
  "jszip.js": jszipJs as unknown as string,
  "mammoth.js": mammothJs as unknown as string,
  "xlsx.js": xlsxJs as unknown as string,
  "marked.js": markedJs as unknown as string,
  "purify.js": purifyJs as unknown as string,
  "epub.js": epubJs as unknown as string,
  "heic2any.js": heicJs as unknown as string,
  "utif.js": utifJs as unknown as string,
  "webtorrent.js": webtorrentJs as unknown as string,
};

const EXT_KIND: Record<string, string> = {};
function reg(kind: string, exts: string[]) {
  for (const e of exts) EXT_KIND[e] = kind;
}
reg("image", ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "jfif"]);
reg("heic", ["heic", "heif"]);
reg("tiff", ["tif", "tiff"]);
reg("video", ["mp4", "mov", "mkv", "webm", "avi", "m4v", "3gp", "ogv"]);
reg("audio", ["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "weba", "mka", "oga"]);
reg("pdf", ["pdf"]);
reg("docx", ["docx"]);
reg("sheet", ["xlsx", "xls", "xlsm", "ods"]);
reg("csv", ["csv", "tsv"]);
reg("pptx", ["pptx"]);
reg("markdown", ["md", "markdown"]);
reg("json", ["json", "jsonc"]);
reg("zip", ["zip", "jar", "epub-zip"]);
reg("epub", ["epub"]);
reg("text", [
  "txt", "log", "xml", "yml", "yaml", "ini", "cfg", "conf", "toml", "env",
  "sh", "bash", "zsh", "bat", "cmd", "ps1", "js", "mjs", "cjs", "ts", "tsx", "jsx",
  "css", "scss", "less", "html", "htm", "py", "go", "rs", "java", "c", "h", "cpp",
  "hpp", "cs", "php", "rb", "sql", "vue", "srt", "vtt", "ass", "dockerfile",
  "gitignore", "properties", "gradle", "kt", "swift", "lua", "pl", "r", "scala",
]);

export function extOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const i = base.lastIndexOf(".");
  return i > 0 ? base.slice(i + 1).toLowerCase() : base.toLowerCase();
}

// 判断一个文件能不能在线预览、用什么方式预览；不能返回 "none"
export function previewKind(name: string, mime: string): string {
  const ext = extOf(name);
  if (EXT_KIND[ext]) return EXT_KIND[ext]!;
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("text/")) return "text";
  return "none";
}

// 按扩展名修正 MIME：很多浏览器上传时给的是 application/octet-stream，
// 不修正的话视频/PDF 明明能播也会被浏览器拒绝。
const MIME_MAP: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", svg: "image/svg+xml", bmp: "image/bmp", ico: "image/x-icon",
  avif: "image/avif", heic: "image/heic", heif: "image/heif", tif: "image/tiff", tiff: "image/tiff",
  mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm",
  avi: "video/x-msvideo", m4v: "video/mp4", "3gp": "video/3gpp", ogv: "video/ogg",
  mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", ogg: "audio/ogg",
  m4a: "audio/mp4", aac: "audio/aac", opus: "audio/opus", weba: "audio/webm",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel", doc: "application/msword", ppt: "application/vnd.ms-powerpoint",
  zip: "application/zip", epub: "application/epub+zip",
  txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8", csv: "text/csv; charset=utf-8",
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
  xml: "application/xml; charset=utf-8",
};

export function mimeFor(name: string, supplied: string): string {
  const byExt = MIME_MAP[extOf(name)];
  if (byExt && (!supplied || supplied === "application/octet-stream" || supplied === "binary/octet-stream")) {
    return byExt;
  }
  return supplied || byExt || "application/octet-stream";
}

// 直接打开 /view/ 时会执行脚本的类型，预览走源码显示，直接访问加沙箱头防 XSS
export function needsSandbox(name: string, mime: string): boolean {
  const ext = extOf(name);
  return ["html", "htm", "svg", "xml", "xhtml"].includes(ext) || mime.includes("text/html");
}

export const PREVIEW_CSS = `
  .pv-doc { width:100%; max-height:76vh; overflow:auto; padding:18px 20px; text-align:left; color:#1c2b1e; background:#f7f5ee; font-family:"PingFang SC","Microsoft YaHei",sans-serif; font-size:14.5px; line-height:1.75; box-sizing:border-box; }
  .pv-doc img { max-width:100%; height:auto; }
  .pv-doc table { border-collapse:collapse; margin:10px 0; font-size:13px; }
  .pv-doc td,.pv-doc th { border:1px solid #c9c4b4; padding:5px 9px; }
  .pv-doc h1,.pv-doc h2,.pv-doc h3 { line-height:1.4; margin:16px 0 8px; }
  .pv-doc pre { background:#eceadf; padding:12px; overflow:auto; border-radius:6px; }
  .pv-doc code { background:#eceadf; padding:1px 5px; border-radius:4px; font-size:13px; }
  .pv-doc pre code { background:none; padding:0; }
  .pv-doc blockquote { border-left:3px solid #b9b29a; margin:10px 0; padding:2px 14px; color:#55503e; }
  .pv-sheet { width:100%; max-height:76vh; display:flex; flex-direction:column; background:#f7f5ee; color:#1c2b1e; font-family:"PingFang SC","Microsoft YaHei",sans-serif; }
  .pv-tabs { display:flex; gap:6px; padding:10px 12px 0; flex-wrap:wrap; }
  .pv-tab { border:1px solid #c9c4b4; background:#eceadf; border-radius:6px 6px 0 0; padding:5px 14px; cursor:pointer; font-size:13px; color:#55503e; }
  .pv-tab.on { background:#fff; color:#1c2b1e; font-weight:700; }
  .pv-grid { overflow:auto; padding:0 12px 12px; }
  .pv-grid table { border-collapse:collapse; font-size:13px; background:#fff; }
  .pv-grid td,.pv-grid th { border:1px solid #ddd8c8; padding:4px 9px; white-space:nowrap; max-width:320px; overflow:hidden; text-overflow:ellipsis; }
  .pv-grid tr:first-child td { background:#eceadf; font-weight:700; }
  .pv-note { padding:8px 12px; font-size:12px; color:#8a8468; }
  .pv-slides { width:100%; max-height:76vh; overflow:auto; padding:16px; background:#23272e; box-sizing:border-box; }
  .pv-slide { background:#fff; color:#222; border-radius:8px; padding:22px 26px; margin:0 auto 16px; max-width:760px; font-family:"PingFang SC","Microsoft YaHei",sans-serif; line-height:1.7; text-align:left; box-shadow:0 6px 24px rgba(0,0,0,.35); }
  .pv-slide .no { font-size:11px; color:#999; margin-bottom:8px; }
  .pv-slide img { max-width:100%; display:block; margin:10px auto; }
  .pv-slide p { margin:4px 0; }
  .pv-zip { width:100%; max-height:76vh; overflow:auto; padding:14px 16px; text-align:left; box-sizing:border-box; font-size:13px; }
  .pv-zip .row { display:flex; gap:10px; align-items:center; padding:6px 8px; border-bottom:1px solid rgba(0,255,157,.08); }
  .pv-zip .nm { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .pv-zip .sz { color:#5f7a8c; flex-shrink:0; }
  .pv-zip button { font-family:inherit; border:1px solid #1c2b3a; background:transparent; color:#00d4ff; border-radius:6px; padding:3px 12px; cursor:pointer; font-size:12.5px; flex-shrink:0; }
  .pv-zip button:hover { border-color:#00d4ff; }
  .pv-back { margin-bottom:10px; }
  .pv-epub { width:100%; background:#f7f5ee; }
  .pv-epub .bar2 { display:flex; gap:8px; justify-content:center; padding:10px; }
  .pv-epub .bar2 button { font-family:inherit; border:1px solid #c9c4b4; background:#eceadf; color:#1c2b1e; border-radius:6px; padding:6px 22px; cursor:pointer; }
  .pv-msg { padding:36px 24px; text-align:center; color:#7fae9c; font-size:13.5px; line-height:1.9; width:100%; box-sizing:border-box; }
  .pv-code { width:100%; max-height:76vh; overflow:auto; padding:16px 18px; font-size:12.5px; line-height:1.65; white-space:pre; text-align:left; box-sizing:border-box; }
`;

// 浏览器端预览逻辑，首页弹窗和分享页共用。renderPreview(container, name, kind, source, size)
// source 是 /view/<id> 地址，或 ZIP 内部文件解出的 Blob。
export const PREVIEW_JS = String.raw`
(function () {
  var MAX_PARSE = 50 * 1024 * 1024;
  var loaded = {};
  function loadLib(file) {
    if (loaded[file]) return loaded[file];
    loaded[file] = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = '/preview-lib/' + file;
      s.onload = resolve;
      s.onerror = function () { reject(new Error('预览组件加载失败')); };
      document.head.appendChild(s);
    });
    return loaded[file];
  }
  function extOf(name) {
    var base = String(name || '').split(/[\\/]/).pop() || '';
    var i = base.lastIndexOf('.');
    return i > 0 ? base.slice(i + 1).toLowerCase() : base.toLowerCase();
  }
  var KIND = {};
  function reg(kind, exts) { exts.forEach(function (e) { KIND[e] = kind; }); }
  reg('image', ['png','jpg','jpeg','gif','webp','svg','bmp','ico','avif','jfif']);
  reg('heic', ['heic','heif']);
  reg('tiff', ['tif','tiff']);
  reg('video', ['mp4','mov','mkv','webm','avi','m4v','3gp','ogv']);
  reg('audio', ['mp3','wav','flac','ogg','m4a','aac','opus','weba','mka','oga']);
  reg('pdf', ['pdf']);
  reg('docx', ['docx']);
  reg('sheet', ['xlsx','xls','xlsm','ods']);
  reg('csv', ['csv','tsv']);
  reg('pptx', ['pptx']);
  reg('markdown', ['md','markdown']);
  reg('json', ['json','jsonc']);
  reg('zip', ['zip','jar']);
  reg('epub', ['epub']);
  reg('text', ['txt','log','xml','yml','yaml','ini','cfg','conf','toml','env','sh','bash','zsh','bat','cmd','ps1','js','mjs','cjs','ts','tsx','jsx','css','scss','less','html','htm','py','go','rs','java','c','h','cpp','hpp','cs','php','rb','sql','vue','srt','vtt','ass','properties','gradle','kt','swift','lua','pl','r','scala','dockerfile','gitignore']);
  function kindOf(name) { return KIND[extOf(name)] || 'none'; }
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function msg(box, text) {
    box.innerHTML = '';
    var d = document.createElement('div');
    d.className = 'pv-msg';
    d.textContent = text;
    box.appendChild(d);
  }
  function fail(box, what) {
    msg(box, what + '预览失败，文件可能已损坏或格式太特殊，点下载按钮保存到本地打开。');
  }
  function getBlob(source) {
    if (source instanceof Blob) return Promise.resolve(source);
    return fetch(source).then(function (r) {
      if (!r.ok) throw new Error('fetch ' + r.status);
      return r.blob();
    });
  }
  function getBuffer(source, size) {
    if (size && size > MAX_PARSE) return Promise.reject(new Error('too-big'));
    return getBlob(source).then(function (b) {
      if (b.size > MAX_PARSE) throw new Error('too-big');
      return b.arrayBuffer();
    });
  }
  function clean(html) {
    return window.DOMPurify ? window.DOMPurify.sanitize(html) : '';
  }
  function renderImage(box, source) {
    box.innerHTML = '';
    var img = document.createElement('img');
    img.alt = '';
    if (source instanceof Blob) img.src = URL.createObjectURL(source);
    else img.src = source;
    img.onerror = function () { fail(box, '图片'); };
    box.appendChild(img);
  }
  function renderMedia(box, source, tag, label) {
    box.innerHTML = '';
    var el = document.createElement(tag);
    el.controls = true;
    el.preload = 'metadata';
    if (source instanceof Blob) el.src = URL.createObjectURL(source);
    else el.src = source;
    el.onerror = function () {
      msg(box, '这个' + label + '的编码浏览器播不了（常见于 H.265、AVI、MKV 里的特殊编码）。可以下载到本地用播放器打开，或上传前转成 MP4（H.264 + AAC）就能在线播。');
    };
    box.appendChild(el);
  }
  function renderPdf(box, source) {
    box.innerHTML = '';
    var f = document.createElement('iframe');
    f.src = source instanceof Blob ? URL.createObjectURL(source) : source;
    box.appendChild(f);
  }
  function renderText(box, name, kind, source) {
    var p;
    if (source instanceof Blob) {
      p = source.slice(0, 262144).text();
    } else {
      p = fetch(source, { headers: { Range: 'bytes=0-262143' } }).then(function (r) {
        if (!r.ok && r.status !== 206) throw new Error('fetch');
        return r.text();
      });
    }
    return p.then(function (t) {
      var truncated = t.length >= 262144;
      if (kind === 'markdown') {
        return loadLib('marked.js').then(function () { return loadLib('purify.js'); }).then(function () {
          box.innerHTML = '';
          var d = document.createElement('div');
          d.className = 'pv-doc';
          d.innerHTML = clean(window.marked.parse(t));
          box.appendChild(d);
        });
      }
      if (kind === 'json') {
        try { t = JSON.stringify(JSON.parse(t), null, 2); } catch (e) {}
      }
      box.innerHTML = '';
      var pre = document.createElement('pre');
      pre.className = 'pv-code';
      pre.textContent = t + (truncated ? '\n\n…（文件太长，只显示前 256KB，下载看完整内容）' : '');
      box.appendChild(pre);
    });
  }
  function tableHtml(rows) {
    var html = '<table>';
    rows.forEach(function (row) {
      html += '<tr>';
      row.forEach(function (cell) {
        html += '<td>' + String(cell == null ? '' : cell).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</td>';
      });
      html += '</tr>';
    });
    return html + '</table>';
  }
  function sheetView(box, sheets) {
    box.innerHTML = '';
    var wrap = document.createElement('div');
    wrap.className = 'pv-sheet';
    var tabs = document.createElement('div');
    tabs.className = 'pv-tabs';
    var grid = document.createElement('div');
    grid.className = 'pv-grid';
    var note = document.createElement('div');
    note.className = 'pv-note';
    function show(i) {
      Array.prototype.forEach.call(tabs.children, function (b, j) { b.className = 'pv-tab' + (j === i ? ' on' : ''); });
      var rows = sheets[i].rows;
      grid.innerHTML = tableHtml(rows);
      note.textContent = sheets[i].note || '';
    }
    sheets.forEach(function (s, i) {
      var b = document.createElement('button');
      b.className = 'pv-tab';
      b.textContent = s.name;
      b.onclick = function () { show(i); };
      tabs.appendChild(b);
    });
    if (sheets.length > 1) wrap.appendChild(tabs);
    wrap.appendChild(grid);
    wrap.appendChild(note);
    box.appendChild(wrap);
    show(0);
  }
  function capRows(rows) {
    var note = '';
    if (rows.length > 500) { note = '只显示前 500 行，下载看完整表格。'; rows = rows.slice(0, 500); }
    rows = rows.map(function (r) { return r.slice(0, 50); });
    return { rows: rows, note: note };
  }
  function renderSheet(box, source, size) {
    return loadLib('xlsx.js').then(function () { return getBuffer(source, size); }).then(function (buf) {
      var wb = window.XLSX.read(buf, { type: 'array' });
      var sheets = wb.SheetNames.map(function (name) {
        var rows = window.XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' });
        var capped = capRows(rows);
        return { name: name, rows: capped.rows, note: capped.note };
      });
      if (!sheets.length) throw new Error('empty');
      sheetView(box, sheets);
    });
  }
  function parseCsv(text, delim) {
    var rows = [], row = [], cell = '', quoted = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (quoted) {
        if (c === '"') {
          if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
        } else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
      else if (c !== '\r') cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }
  function renderCsv(box, name, source) {
    var p = source instanceof Blob ? source.slice(0, 2097152).text()
      : fetch(source, { headers: { Range: 'bytes=0-2097151' } }).then(function (r) { return r.text(); });
    return p.then(function (t) {
      var delim = extOf(name) === 'tsv' ? '\t' : (t.split('\n')[0].indexOf(';') > t.split('\n')[0].indexOf(',') ? ';' : ',');
      var capped = capRows(parseCsv(t, delim));
      sheetView(box, [{ name: name, rows: capped.rows, note: capped.note }]);
    });
  }
  function renderDocx(box, source, size) {
    return loadLib('mammoth.js').then(function () { return loadLib('purify.js'); })
      .then(function () { return getBuffer(source, size); })
      .then(function (buf) { return window.mammoth.convertToHtml({ arrayBuffer: buf }); })
      .then(function (res) {
        box.innerHTML = '';
        var d = document.createElement('div');
        d.className = 'pv-doc';
        d.innerHTML = clean(res.value) || '<p>（文档是空的）</p>';
        box.appendChild(d);
      });
  }
  function xmlText(el, tag) {
    var nodes = el.getElementsByTagName(tag);
    var out = [];
    for (var i = 0; i < nodes.length; i++) out.push(nodes[i].textContent);
    return out;
  }
  function renderPptx(box, source, size) {
    return loadLib('jszip.js').then(function () { return getBuffer(source, size); })
      .then(function (buf) { return window.JSZip.loadAsync(buf); })
      .then(function (zip) {
        var slideFiles = Object.keys(zip.files).filter(function (p) {
          return /^ppt\/slides\/slide\d+\.xml$/.test(p);
        }).sort(function (a, b) {
          return Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]);
        });
        if (!slideFiles.length) throw new Error('no slides');
        var parser = new DOMParser();
        var chain = Promise.resolve([]);
        slideFiles.forEach(function (path, idx) {
          chain = chain.then(function (slides) {
            return zip.file(path).async('string').then(function (xml) {
              var doc = parser.parseFromString(xml, 'application/xml');
              var paras = [];
              var pNodes = doc.getElementsByTagName('a:p');
              for (var i = 0; i < pNodes.length; i++) {
                var t = xmlText(pNodes[i], 'a:t').join('');
                if (t.trim()) paras.push(t);
              }
              var relPath = path.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels';
              var relFile = zip.file(relPath);
              var imgIds = [];
              var blips = doc.getElementsByTagName('a:blip');
              for (var j = 0; j < blips.length; j++) {
                var rid = blips[j].getAttribute('r:embed');
                if (rid) imgIds.push(rid);
              }
              var imgPromise = Promise.resolve([]);
              if (relFile && imgIds.length) {
                imgPromise = relFile.async('string').then(function (relXml) {
                  var relDoc = parser.parseFromString(relXml, 'application/xml');
                  var rels = {};
                  var relNodes = relDoc.getElementsByTagName('Relationship');
                  for (var k = 0; k < relNodes.length; k++) {
                    rels[relNodes[k].getAttribute('Id')] = relNodes[k].getAttribute('Target');
                  }
                  var jobs = imgIds.map(function (rid) {
                    var target = rels[rid];
                    if (!target) return Promise.resolve(null);
                    var mediaPath = target.replace(/^\.\.\//, 'ppt/').replace(/^\//, '');
                    var mf = zip.file(mediaPath);
                    if (!mf) return Promise.resolve(null);
                    return mf.async('blob').then(function (b) { return URL.createObjectURL(b); }).catch(function () { return null; });
                  });
                  return Promise.all(jobs);
                });
              }
              return imgPromise.then(function (imgs) {
                slides.push({ no: idx + 1, paras: paras, imgs: imgs.filter(Boolean) });
                return slides;
              });
            });
          });
        });
        return chain;
      })
      .then(function (slides) {
        box.innerHTML = '';
        var wrap = document.createElement('div');
        wrap.className = 'pv-slides';
        slides.forEach(function (s) {
          var card = document.createElement('div');
          card.className = 'pv-slide';
          var no = document.createElement('div');
          no.className = 'no';
          no.textContent = '第 ' + s.no + ' 页 / 共 ' + slides.length + ' 页';
          card.appendChild(no);
          s.paras.forEach(function (t) {
            var p = document.createElement('p');
            p.textContent = t;
            card.appendChild(p);
          });
          s.imgs.forEach(function (src) {
            var img = document.createElement('img');
            img.src = src;
            card.appendChild(img);
          });
          if (!s.paras.length && !s.imgs.length) {
            var empty = document.createElement('p');
            empty.textContent = '（这一页没有可提取的文字或图片）';
            card.appendChild(empty);
          }
          wrap.appendChild(card);
        });
        box.appendChild(wrap);
      });
  }
  function renderZip(box, name, source, size, depth) {
    return loadLib('jszip.js').then(function () { return getBuffer(source, size); })
      .then(function (buf) { return window.JSZip.loadAsync(buf); })
      .then(function (zip) {
        var entries = Object.keys(zip.files).map(function (p) { return zip.files[p]; })
          .filter(function (f) { return !f.dir; });
        box.innerHTML = '';
        var wrap = document.createElement('div');
        wrap.className = 'pv-zip';
        var head = document.createElement('div');
        head.className = 'pv-note';
        head.textContent = name + ' · 共 ' + entries.length + ' 个文件' + (entries.length > 2000 ? '，只显示前 2000 个' : '');
        wrap.appendChild(head);
        entries.slice(0, 2000).forEach(function (f) {
          var row = document.createElement('div');
          row.className = 'row';
          var nm = document.createElement('span');
          nm.className = 'nm';
          nm.textContent = f.name;
          nm.title = f.name;
          var sz = document.createElement('span');
          sz.className = 'sz';
          var uncompressed = f._data && f._data.uncompressedSize;
          sz.textContent = uncompressed != null ? fmtSize(uncompressed) : '';
          row.appendChild(nm);
          row.appendChild(sz);
          var kind = kindOf(f.name);
          if (kind !== 'none' && depth < 2) {
            var btn = document.createElement('button');
            btn.textContent = '预览';
            btn.onclick = function () {
              if (uncompressed != null && uncompressed > MAX_PARSE) {
                msg(box, '这个文件解压后有 ' + fmtSize(uncompressed) + '，太大了不能在线预览，下载压缩包到本地打开。');
                return;
              }
              btn.textContent = '解压中…';
              f.async('blob').then(function (blob) {
                var inner = document.createElement('div');
                box.innerHTML = '';
                var back = document.createElement('button');
                back.className = 'pv-tab pv-back';
                back.textContent = '← 返回压缩包目录';
                back.onclick = function () { renderZip(box, name, source, size, depth); };
                box.appendChild(back);
                box.appendChild(inner);
                renderPreview(inner, f.name, kind, blob, blob.size, depth + 1);
              }).catch(function () { fail(box, '压缩包内文件'); });
            };
            row.appendChild(btn);
          }
          wrap.appendChild(row);
        });
        box.appendChild(wrap);
      });
  }
  function renderEpub(box, source, size) {
    return loadLib('jszip.js').then(function () { return loadLib('epub.js'); })
      .then(function () { return getBuffer(source, size); })
      .then(function (buf) {
        box.innerHTML = '';
        var wrap = document.createElement('div');
        wrap.className = 'pv-epub';
        var view = document.createElement('div');
        view.style.height = '68vh';
        var bar = document.createElement('div');
        bar.className = 'bar2';
        var prev = document.createElement('button');
        prev.textContent = '上一页';
        var next = document.createElement('button');
        next.textContent = '下一页';
        bar.appendChild(prev);
        bar.appendChild(next);
        wrap.appendChild(view);
        wrap.appendChild(bar);
        box.appendChild(wrap);
        var book = window.ePub(buf);
        var rendition = book.renderTo(view, { width: '100%', height: '100%', flow: 'scrolled-doc' });
        rendition.display();
        prev.onclick = function () { rendition.prev(); };
        next.onclick = function () { rendition.next(); };
      });
  }
  function renderHeic(box, source, size) {
    return loadLib('heic2any.js').then(function () { return getBlob(source); })
      .then(function (blob) {
        if (blob.size > MAX_PARSE) throw new Error('too-big');
        return window.heic2any({ blob: blob, toType: 'image/jpeg', quality: 0.85 });
      })
      .then(function (out) {
        var blob = Array.isArray(out) ? out[0] : out;
        renderImage(box, blob);
      });
  }
  function renderTiff(box, source, size) {
    return loadLib('utif.js').then(function () { return getBuffer(source, size); })
      .then(function (buf) {
        var ifds = window.UTIF.decode(buf);
        if (!ifds.length) throw new Error('empty');
        window.UTIF.decodeImage(buf, ifds[0]);
        var rgba = window.UTIF.toRGBA8(ifds[0]);
        var canvas = document.createElement('canvas');
        canvas.width = ifds[0].width;
        canvas.height = ifds[0].height;
        canvas.style.maxWidth = '100%';
        canvas.style.maxHeight = '78vh';
        var ctx = canvas.getContext('2d');
        var imgData = ctx.createImageData(canvas.width, canvas.height);
        imgData.data.set(rgba);
        ctx.putImageData(imgData, 0, 0);
        box.innerHTML = '';
        box.appendChild(canvas);
      });
  }
  function renderPreview(box, name, kind, source, size, depth) {
    depth = depth || 0;
    kind = kind || kindOf(name);
    msg(box, '正在打开预览…');
    var p;
    try {
      if (kind === 'image') { renderImage(box, source); return; }
      if (kind === 'video') { renderMedia(box, source, 'video', '视频'); return; }
      if (kind === 'audio') { renderMedia(box, source, 'audio', '音频'); return; }
      if (kind === 'pdf') { renderPdf(box, source); return; }
      if (kind === 'docx') p = renderDocx(box, source, size);
      else if (kind === 'sheet') p = renderSheet(box, source, size);
      else if (kind === 'csv') p = renderCsv(box, name, source);
      else if (kind === 'pptx') p = renderPptx(box, source, size);
      else if (kind === 'zip') p = renderZip(box, name, source, size, depth);
      else if (kind === 'epub') p = renderEpub(box, source, size);
      else if (kind === 'heic') p = renderHeic(box, source, size);
      else if (kind === 'tiff') p = renderTiff(box, source, size);
      else if (kind === 'markdown' || kind === 'json' || kind === 'text') p = renderText(box, name, kind, source);
      else { msg(box, '这个文件不能在线预览，点下载按钮保存到本地打开。'); return; }
    } catch (e) {
      fail(box, '');
      return;
    }
    p.catch(function (e) {
      if (e && e.message === 'too-big') {
        msg(box, '文件超过 50MB，在线预览会卡，点下载按钮保存到本地打开。');
      } else {
        fail(box, '');
      }
    });
  }
  window.renderPreview = renderPreview;
  window.previewKindOf = kindOf;
})();
`;
