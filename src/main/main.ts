import { app, BrowserWindow, dialog, ipcMain, OpenDialogOptions, shell } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { autoUpdater } from "electron-updater";
import { DiscoveryService } from "./discovery";
import { FileStore } from "./storage";
import { LanServer } from "./lanServer";
import { AddFilesResult, DownloadProgress, SharedFile, SpaceInfo, SpeedTestResult, UpdateState } from "../shared/types";

const TRANSFER_BUFFER_BYTES = 1024 * 1024;
const SPEED_TEST_BYTES = 64 * 1024 * 1024;

let mainWindow: BrowserWindow | null = null;
let store: FileStore;
let lanServer: LanServer;
let discovery: DiscoveryService;
let localSpaceId = "";
let latestUpdateVersion: string | undefined;

const localAppData = process.env.LOCALAPPDATA;
if (localAppData) {
  app.setPath("userData", path.join(localAppData, "ObmenPoWifi"));
}

const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    title: "Обмен по Wi-Fi",
    backgroundColor: "#111111",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  if (isDev) {
    await mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL!);
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    await mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));
  }
}

function setupIpc(): void {
  ipcMain.handle("app:get-status", () => lanServer.status());
  ipcMain.handle("spaces:list", () => listSpaces());

  ipcMain.handle("files:list", async (_event, spaceId: string): Promise<SharedFile[]> => {
    if (spaceId === localSpaceId) {
      return store.list().map((file) => store.publicFile(file));
    }

    const space = listSpaces().find((item) => item.id === spaceId);
    return space ? fetchRemoteFiles(space) : [];
  });

  ipcMain.handle("files:choose", async (): Promise<AddFilesResult> => {
    const dialogOptions: OpenDialogOptions = {
      title: "Добавить файлы в пространство",
      properties: ["openFile", "multiSelections"]
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);

    if (result.canceled || !result.filePaths.length) {
      return { added: [], failed: [] };
    }

    return addFiles(result.filePaths);
  });

  ipcMain.handle("files:add", async (_event, filePaths: string[]): Promise<AddFilesResult> => {
    return addFiles(filePaths);
  });

  ipcMain.handle("files:save", async (_event, spaceId: string, id: string): Promise<{ saved: boolean; path?: string }> => {
    if (spaceId === localSpaceId) {
      return saveLocalFile(id);
    }

    const space = listSpaces().find((item) => item.id === spaceId);
    if (!space) {
      throw new Error("Пространство не найдено");
    }

    return saveRemoteFile(space, id);
  });

  ipcMain.handle("network:speed-test", async (_event, spaceId: string): Promise<SpeedTestResult> => {
    const space = listSpaces().find((item) => item.id === spaceId);
    if (!space) {
      throw new Error("Пространство не найдено");
    }
    return runSpeedTest(space);
  });

  ipcMain.handle("updates:check", async (): Promise<void> => {
    await checkForUpdates();
  });

  ipcMain.handle("updates:download", async (): Promise<void> => {
    await autoUpdater.downloadUpdate();
  });

  ipcMain.handle("updates:install", async (): Promise<void> => {
    autoUpdater.quitAndInstall(false, true);
  });

  ipcMain.handle("files:remove", async (_event, id: string): Promise<void> => {
    await store.remove(id);
    notifyFilesChanged();
  });

  ipcMain.handle("storage:open", async (): Promise<void> => {
    await shell.openPath(path.join(app.getPath("userData"), "shared-files"));
  });
}

function setupAutoUpdater(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on("checking-for-update", () => {
    emitUpdateState({ state: "checking" });
  });

  autoUpdater.on("update-available", (info) => {
    latestUpdateVersion = info.version;
    emitUpdateState({ state: "available", version: info.version });
  });

  autoUpdater.on("update-not-available", () => {
    emitUpdateState({ state: "not-available" });
  });

  autoUpdater.on("download-progress", (progress) => {
    emitUpdateState({
      state: "downloading",
      version: latestUpdateVersion,
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    emitUpdateState({ state: "downloaded", version: info.version });
  });

  autoUpdater.on("error", (error) => {
    emitUpdateState({ state: "error", message: formatUpdateError(error) });
  });
}

async function checkForUpdates(): Promise<void> {
  if (isDev) {
    emitUpdateState({ state: "not-available" });
    return;
  }

  await autoUpdater.checkForUpdates();
}

function formatUpdateError(error: Error): string {
  const message = error.message || "";
  if (message.includes("404") && message.includes("github.com")) {
    return "GitHub-репозиторий обновлений пока не найден или не опубликован. Проверьте owner/repo в package.json и создайте первый Release.";
  }
  if (message.includes("401") || message.includes("403") || message.toLowerCase().includes("authentication")) {
    return "GitHub не дал доступ к обновлениям. Для автообновлений нужен публичный репозиторий Releases или корректная настройка доступа.";
  }
  if (message.includes("ENOTFOUND") || message.includes("ECONNREFUSED") || message.includes("ETIMEDOUT")) {
    return "Не удалось подключиться к GitHub. Проверьте интернет и попробуйте позже.";
  }

  return stripHtml(message)
    .replace(/cookie:[\s\S]*/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240) || "Не удалось проверить обновление.";
}

function stripHtml(value: string): string {
  return value.replace(/<[^>]*>/g, " ");
}

function listSpaces(): SpaceInfo[] {
  const status = lanServer.status();
  return [
    {
      id: localSpaceId,
      name: "Мое пространство",
      host: status.lanIp,
      url: status.shareUrl,
      isLocal: true
    },
    ...discovery.listSpaces()
  ];
}

async function addFiles(filePaths: string[]): Promise<AddFilesResult> {
  const uniquePaths = Array.from(new Set(filePaths.filter(Boolean)));
  const result = await store.addMany(uniquePaths);
  if (result.added.length) {
    notifyFilesChanged();
  }
  return {
    added: result.added.map((file) => store.publicFile(file)),
    failed: result.failed
  };
}

async function saveLocalFile(id: string): Promise<{ saved: boolean; path?: string }> {
  const file = store.get(id);
  if (!file) {
    throw new Error("Файл не найден");
  }

  const targetPath = await showSaveDialog(file.originalName);
  if (!targetPath) {
    return { saved: false };
  }

  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  await transferToFile({
    fileId: file.id,
    fileName: file.originalName,
    totalBytes: file.size,
    targetPath,
    source: () => fs.createReadStream(file.storedPath, { highWaterMark: TRANSFER_BUFFER_BYTES }),
    append: false
  });
  return { saved: true, path: targetPath };
}

async function saveRemoteFile(space: SpaceInfo, id: string): Promise<{ saved: boolean; path?: string }> {
  const files = await fetchRemoteFiles(space);
  const file = files.find((item) => item.id === id);
  if (!file) {
    throw new Error("Файл не найден в удаленном пространстве");
  }

  const targetPath = await showSaveDialog(file.originalName);
  if (!targetPath) {
    return { saved: false };
  }

  await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
  const partialPath = `${targetPath}.part`;
  const existingBytes = await getExistingPartialBytes(partialPath, file.size);
  const headers: Record<string, string> = {};
  if (existingBytes > 0) {
    headers.Range = `bytes=${existingBytes}-`;
  }

  const response = await fetch(`${space.url}/download/${encodeURIComponent(id)}`, { headers });
  if (!response.ok || !response.body) {
    throw new Error("Не удалось скачать файл");
  }

  const serverAcceptedResume = existingBytes > 0 && response.status === 206;
  const append = serverAcceptedResume;
  const initialBytes = serverAcceptedResume ? existingBytes : 0;

  await transferToFile({
    fileId: file.id,
    fileName: file.originalName,
    totalBytes: file.size,
    targetPath: partialPath,
    source: () => Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
    append,
    initialBytes
  });

  await fs.promises.rename(partialPath, targetPath);
  emitDownloadProgress({
    fileId: file.id,
    fileName: file.originalName,
    receivedBytes: file.size,
    totalBytes: file.size,
    bytesPerSecond: 0,
    done: true
  });
  return { saved: true, path: targetPath };
}

async function transferToFile({
  fileId,
  fileName,
  totalBytes,
  targetPath,
  source,
  append,
  initialBytes = 0
}: {
  fileId: string;
  fileName: string;
  totalBytes: number;
  targetPath: string;
  source: () => NodeJS.ReadableStream;
  append: boolean;
  initialBytes?: number;
}): Promise<void> {
  let receivedBytes = initialBytes;
  let lastReportAt = Date.now();
  let lastReportBytes = receivedBytes;
  const startedAt = Date.now();

  emitDownloadProgress({
    fileId,
    fileName,
    receivedBytes,
    totalBytes,
    bytesPerSecond: 0,
    done: false
  });

  const progress = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      receivedBytes += chunk.length;
      const now = Date.now();
      if (now - lastReportAt >= 300) {
        const elapsedSeconds = Math.max((now - lastReportAt) / 1000, 0.001);
        emitDownloadProgress({
          fileId,
          fileName,
          receivedBytes,
          totalBytes,
          bytesPerSecond: (receivedBytes - lastReportBytes) / elapsedSeconds,
          done: false
        });
        lastReportAt = now;
        lastReportBytes = receivedBytes;
      }
      callback(null, chunk);
    }
  });

  await pipeline(
    source(),
    progress,
    fs.createWriteStream(targetPath, {
      flags: append ? "a" : "w",
      highWaterMark: TRANSFER_BUFFER_BYTES
    })
  );

  const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.001);
  emitDownloadProgress({
    fileId,
    fileName,
    receivedBytes,
    totalBytes,
    bytesPerSecond: Math.max((receivedBytes - initialBytes) / elapsedSeconds, 0),
    done: true
  });
}

async function getExistingPartialBytes(partialPath: string, totalBytes: number): Promise<number> {
  try {
    const stat = await fs.promises.stat(partialPath);
    if (!stat.isFile() || stat.size >= totalBytes) {
      await fs.promises.rm(partialPath, { force: true });
      return 0;
    }
    return stat.size;
  } catch {
    return 0;
  }
}

async function fetchRemoteFiles(space: SpaceInfo): Promise<SharedFile[]> {
  const response = await fetch(`${space.url}/api/files`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    throw new Error(`Не удалось открыть пространство ${space.name}`);
  }
  return response.json() as Promise<SharedFile[]>;
}

async function runSpeedTest(space: SpaceInfo): Promise<SpeedTestResult> {
  const startedAt = performance.now();
  const response = await fetch(`${space.url}/api/speed-test?bytes=${SPEED_TEST_BYTES}`, {
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok || !response.body) {
    throw new Error("Не удалось выполнить тест скорости");
  }

  let bytes = 0;
  for await (const chunk of Readable.fromWeb(response.body as import("node:stream/web").ReadableStream)) {
    bytes += Buffer.byteLength(chunk as Buffer);
  }

  const milliseconds = Math.max(performance.now() - startedAt, 1);
  const megabytesPerSecond = bytes / 1024 / 1024 / (milliseconds / 1000);
  return {
    bytes,
    milliseconds,
    megabytesPerSecond,
    megabitsPerSecond: megabytesPerSecond * 8
  };
}

async function showSaveDialog(defaultPath: string): Promise<string | null> {
  const saveOptions = {
    title: "Скачать файл",
    defaultPath
  };
  const result = mainWindow
    ? await dialog.showSaveDialog(mainWindow, saveOptions)
    : await dialog.showSaveDialog(saveOptions);

  return result.canceled || !result.filePath ? null : result.filePath;
}

function notifyFilesChanged(): void {
  mainWindow?.webContents.send("files:changed");
}

function notifySpacesChanged(): void {
  mainWindow?.webContents.send("spaces:changed");
}

function emitDownloadProgress(progress: DownloadProgress): void {
  mainWindow?.webContents.send("download:progress", progress);
}

function emitUpdateState(state: UpdateState): void {
  mainWindow?.webContents.send("updates:state", state);
}

app.setName("Обмен по Wi-Fi");

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) {
      return;
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    localSpaceId = crypto.randomUUID();
    const dataDir = app.getPath("userData");
    await migrateLegacyStorage(dataDir);
    store = await FileStore.create(dataDir, path.join(dataDir, "shared-files"));
    lanServer = new LanServer(store);
    await lanServer.start();
    discovery = new DiscoveryService(localSpaceId, osUserSpaceName(), () => lanServer.getPort(), notifySpacesChanged);
    discovery.start();
    setupIpc();
    setupAutoUpdater();
    await createWindow();
    setTimeout(() => {
      void checkForUpdates();
    }, 2500);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow();
      }
    });
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  discovery?.stop();
});

function osUserSpaceName(): string {
  return `${app.getName()} - ${process.env.COMPUTERNAME || "Компьютер"}`;
}

async function migrateLegacyStorage(newDataDir: string): Promise<void> {
  const appData = app.getPath("appData");
  const legacyCandidates = [
    path.join(appData, "Обмен по Wi-Fi"),
    path.join(appData, "obmen-po-wifi")
  ].filter((candidate) => path.resolve(candidate) !== path.resolve(newDataDir));

  await fs.promises.mkdir(newDataDir, { recursive: true });

  for (const legacyDir of legacyCandidates) {
    try {
      const stat = await fs.promises.stat(legacyDir);
      if (!stat.isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }

    await copyIfMissing(path.join(legacyDir, "files.sqlite"), path.join(newDataDir, "files.sqlite"));
    await copyDirectoryContentsIfMissing(path.join(legacyDir, "shared-files"), path.join(newDataDir, "shared-files"));
  }
}

async function copyIfMissing(source: string, target: string): Promise<void> {
  try {
    await fs.promises.access(source);
    await fs.promises.access(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).path === target || (error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      } catch {
        // Best-effort migration: a missing legacy file or existing target is not fatal.
      }
    }
  }
}

async function copyDirectoryContentsIfMissing(sourceDir: string, targetDir: string): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(sourceDir, { withFileTypes: true });
  } catch {
    return;
  }

  await fs.promises.mkdir(targetDir, { recursive: true });
  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    const target = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryContentsIfMissing(source, target);
    } else if (entry.isFile()) {
      await copyIfMissing(source, target);
    }
  }
}
