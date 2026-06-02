import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { lookup as lookupMime } from "mime-types";
import { ServerStatus } from "../shared/types";
import { getLanIp } from "./discovery";
import { FileStore } from "./storage";

const TRANSFER_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_SPEED_TEST_BYTES = 64 * 1024 * 1024;
const MAX_SPEED_TEST_BYTES = 512 * 1024 * 1024;

export class LanServer {
  private server: http.Server | null = null;
  private port = 0;
  private warning: string | null = null;

  constructor(private readonly store: FileStore) {}

  async start(): Promise<void> {
    if (this.server) {
      return;
    }

    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        console.error("LAN server error", error);
        sendJson(res, 500, { error: "Внутренняя ошибка сервера" });
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(0, "0.0.0.0", () => {
        this.server?.off("error", reject);
        const address = this.server?.address();
        if (address && typeof address === "object") {
          this.port = address.port;
        }
        resolve();
      });
    });

    const lanIp = getLanIp();
    this.warning = lanIp === "127.0.0.1"
      ? "Не найден сетевой IP. Проверьте, что ПК подключен к Wi-Fi или локальной сети."
      : null;
  }

  status(): ServerStatus {
    const lanIp = getLanIp();
    return {
      running: Boolean(this.server),
      port: this.port,
      lanIp,
      shareUrl: this.port ? `http://${lanIp}:${this.port}` : "",
      warning: this.warning
    };
  }

  getPort(): number {
    return this.port;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && url.pathname === "/") {
      sendHtml(res, browserPageHtml());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/files") {
      sendJson(res, 200, this.store.list().map((file) => this.store.publicFile(file)));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/speed-test") {
      await this.speedTest(url, res);
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/download/")) {
      const fileId = decodeURIComponent(url.pathname.slice("/download/".length));
      await this.download(fileId, req, res);
      return;
    }

    sendJson(res, 404, { error: "Не найдено" });
  }

  private async speedTest(url: URL, res: http.ServerResponse): Promise<void> {
    const requested = Number(url.searchParams.get("bytes") ?? DEFAULT_SPEED_TEST_BYTES);
    const totalBytes = clampSafeInteger(requested, 1024 * 1024, MAX_SPEED_TEST_BYTES);
    const chunk = Buffer.alloc(TRANSFER_BUFFER_BYTES);
    let sent = 0;

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": totalBytes,
      "Cache-Control": "no-store"
    });

    while (sent < totalBytes) {
      const size = Math.min(chunk.length, totalBytes - sent);
      if (!res.write(size === chunk.length ? chunk : chunk.subarray(0, size))) {
        await new Promise<void>((resolve) => res.once("drain", resolve));
      }
      sent += size;
    }
    res.end();
  }

  private async download(fileId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const file = this.store.get(fileId);
    if (!file) {
      sendJson(res, 404, { error: "Файл не найден" });
      return;
    }

    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(file.storedPath);
    } catch {
      sendJson(res, 404, { error: "Файл отсутствует в хранилище" });
      return;
    }

    const range = req.headers.range;
    const mime = lookupMime(path.extname(file.originalName)) || "application/octet-stream";
    const safeName = encodeURIComponent(file.originalName);
    const commonHeaders = {
      "Content-Type": mime,
      "Content-Disposition": `attachment; filename*=UTF-8''${safeName}`,
      "Accept-Ranges": "bytes"
    };

    if (range) {
      const parsed = parseRange(range, stat.size);
      if (!parsed) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return;
      }

      res.writeHead(206, {
        ...commonHeaders,
        "Content-Length": parsed.end - parsed.start + 1,
        "Content-Range": `bytes ${parsed.start}-${parsed.end}/${stat.size}`
      });
      await pipeline(
        fs.createReadStream(file.storedPath, {
          start: parsed.start,
          end: parsed.end,
          highWaterMark: TRANSFER_BUFFER_BYTES
        }),
        res
      );
      return;
    }

    res.writeHead(200, {
      ...commonHeaders,
      "Content-Length": stat.size
    });
    await pipeline(fs.createReadStream(file.storedPath, { highWaterMark: TRANSFER_BUFFER_BYTES }), res);
  }
}

function clampSafeInteger(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, value));
}

function parseRange(range: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match) {
    return null;
  }

  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : size - 1;

  if (!match[1] && match[2]) {
    const suffixLength = Number(match[2]);
    start = Math.max(size - suffixLength, 0);
    end = size - 1;
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end >= size || start > end) {
    return null;
  }

  return { start, end };
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*"
  });
  res.end(JSON.stringify(payload));
}

function sendHtml(res: http.ServerResponse, html: string): void {
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(html);
}

function browserPageHtml(): string {
  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Обмен по Wi-Fi</title>
  <style>
    :root { font-family: "Segoe UI", Arial, sans-serif; background: #111; color: #f3f3f3; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; background: #111; }
    button { font: inherit; }
    .explorer { min-height: 100vh; display: grid; grid-template-rows: auto auto minmax(0, 1fr); }
    .addressbar { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 10px; align-items: center; padding: 10px 12px; border-bottom: 1px solid #2b2b2b; background: #1f1f1f; }
    .controls { display: flex; gap: 4px; }
    .controls button { width: 32px; height: 32px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: #f2f2f2; cursor: pointer; }
    .controls button:hover { background: #33383d; }
    .pathbox { min-width: 0; height: 34px; display: flex; align-items: center; gap: 10px; border-radius: 5px; background: #2a2a2a; padding: 0 12px; white-space: nowrap; overflow: hidden; }
    .commandbar { min-height: 46px; display: flex; align-items: center; gap: 12px; padding: 6px 14px; border-bottom: 1px solid #292929; background: #191919; color: #cfcfcf; font-size: 13px; }
    .workspace-title { padding: 16px 18px 8px; }
    .workspace-title h1 { margin: 0; font-size: 20px; font-weight: 600; }
    .workspace-title p { margin: 5px 0 0; color: #aaa; }
    .file-space { padding: 12px 18px 28px; }
    .tile-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); align-content: start; gap: 18px 14px; }
    .file-tile { height: 118px; display: grid; grid-template-rows: 70px minmax(0,1fr); justify-items: center; align-items: center; gap: 6px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: #f2f2f2; padding: 8px 6px; cursor: default; }
    .file-tile:hover { background: #202326; }
    .file-tile.selected { border-color: #6aa9ff; background: #25364b; }
    .file-tile span:last-child { width: 100%; min-width: 0; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; text-align: center; line-height: 1.2; overflow-wrap: anywhere; font-size: 13px; }
    .file-icon { position: relative; width: 48px; height: 58px; display: grid; place-items: end center; border-radius: 2px; background: #f0f0f0; color: #1d1d1d; box-shadow: 0 1px 0 #fff inset, 0 0 0 1px #d8d8d8; padding-bottom: 9px; }
    .file-icon strong { max-width: 40px; overflow: hidden; font-size: 11px; line-height: 1; }
    .paper-corner { position: absolute; right: 0; top: 0; width: 16px; height: 16px; border-left: 1px solid #d0d0d0; border-bottom: 1px solid #d0d0d0; background: linear-gradient(135deg, #d8d8d8 0 50%, #fff 51%); }
    .empty { min-height: 320px; display: grid; place-content: center; justify-items: center; gap: 10px; border: 1px dashed #3b3b3b; border-radius: 6px; color: #aaa; }
    .folder { position: relative; width: 92px; height: 64px; border-radius: 5px; background: linear-gradient(#ffda72, #f2b52e); box-shadow: inset 0 -8px 0 rgba(0,0,0,.08); }
    .folder::before { content: ""; position: absolute; left: 0; top: -12px; width: 42px; height: 20px; border-radius: 5px 5px 0 0; background: #f2b52e; }
    .context-menu { position: fixed; z-index: 50; min-width: 180px; padding: 5px; border: 1px solid #454545; border-radius: 6px; background: #2c2c2c; box-shadow: 0 18px 50px rgba(0,0,0,.45); }
    .context-menu button { width: 100%; border: 0; border-radius: 4px; background: transparent; color: #f2f2f2; padding: 9px 10px; text-align: left; cursor: pointer; }
    .context-menu button:hover { background: #3b4656; }
  </style>
</head>
<body>
  <main class="explorer">
    <header class="addressbar">
      <div class="controls">
        <button type="button">←</button>
        <button type="button">→</button>
        <button type="button" id="refresh">↻</button>
      </div>
      <div class="pathbox"><span>Обмен по Wi-Fi</span><span>›</span><strong>Открытое пространство</strong></div>
    </header>
    <div class="commandbar">
      <span id="count">0 файлов</span>
      <span>ПКМ по файлу → Скачать</span>
    </div>
    <section class="workspace-title">
      <h1>Открытое пространство</h1>
      <p>Доступно без кода для устройств в этой Wi-Fi/LAN сети.</p>
    </section>
    <section class="file-space">
      <div id="file-list"></div>
    </section>
  </main>
  <div class="context-menu" id="context-menu" hidden>
    <button type="button" id="context-download">Скачать</button>
  </div>
  <script>
    const list = document.getElementById('file-list');
    const count = document.getElementById('count');
    const menu = document.getElementById('context-menu');
    const menuDownload = document.getElementById('context-download');
    const formatter = new Intl.NumberFormat('ru-RU');
    let selectedFile = null;

    document.getElementById('refresh').addEventListener('click', loadFiles);
    window.addEventListener('click', () => { menu.hidden = true; });
    menuDownload.addEventListener('click', () => {
      if (selectedFile) location.href = '/download/' + encodeURIComponent(selectedFile.id);
    });
    loadFiles();

    async function loadFiles() {
      const response = await fetch('/api/files');
      const items = await response.json();
      count.textContent = items.length + ' файлов';
      if (!items.length) {
        list.innerHTML = '<div class="empty"><span class="folder"></span><strong>Пока нет файлов</strong><span>Когда владелец добавит файл, он появится здесь.</span></div>';
        return;
      }
      list.innerHTML = '<div class="tile-grid">' + items.map(file => '<button class="file-tile" type="button" data-id="' + escapeHtml(file.id) + '" title="' + escapeHtml(file.originalName) + '\\n' + formatSize(file.size) + '"><span class="file-icon"><span class="paper-corner"></span><strong>' + escapeHtml(ext(file.originalName)) + '</strong></span><span>' + escapeHtml(file.originalName) + '</span></button>').join('') + '</div>';
      for (const tile of document.querySelectorAll('.file-tile')) {
        const file = items.find(item => item.id === tile.dataset.id);
        tile.addEventListener('click', () => {
          selectedFile = file;
          document.querySelectorAll('.file-tile').forEach(item => item.classList.remove('selected'));
          tile.classList.add('selected');
        });
        tile.addEventListener('dblclick', () => {
          location.href = '/download/' + encodeURIComponent(file.id);
        });
        tile.addEventListener('contextmenu', (event) => {
          event.preventDefault();
          selectedFile = file;
          document.querySelectorAll('.file-tile').forEach(item => item.classList.remove('selected'));
          tile.classList.add('selected');
          menu.style.left = event.clientX + 'px';
          menu.style.top = event.clientY + 'px';
          menu.hidden = false;
        });
      }
    }

    function formatSize(bytes) {
      if (bytes < 1024) return bytes + ' Б';
      const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
      let value = bytes;
      let unit = 'Б';
      for (const nextUnit of units) {
        value = value / 1024;
        unit = nextUnit;
        if (value < 1024) break;
      }
      return formatter.format(Math.round(value * 10) / 10) + ' ' + unit;
    }

    function escapeHtml(value) {
      return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[char]));
    }

    function ext(name) {
      const index = name.lastIndexOf('.');
      return (index > -1 ? name.slice(index + 1) : 'FILE').slice(0, 4).toUpperCase();
    }
  </script>
</body>
</html>`;
}
