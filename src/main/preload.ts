import { contextBridge, ipcRenderer, webUtils } from "electron";
import {
  AddFilesResult,
  AppApi,
  DownloadProgress,
  ServerStatus,
  SharedFile,
  SpaceInfo,
  SpeedTestResult,
  UpdateState
} from "../shared/types";

const api: AppApi = {
  getStatus: () => ipcRenderer.invoke("app:get-status") as Promise<ServerStatus>,
  listSpaces: () => ipcRenderer.invoke("spaces:list") as Promise<SpaceInfo[]>,
  listFiles: (spaceId: string) => ipcRenderer.invoke("files:list", spaceId) as Promise<SharedFile[]>,
  chooseFiles: () => ipcRenderer.invoke("files:choose") as Promise<AddFilesResult>,
  addFiles: (paths: string[]) => ipcRenderer.invoke("files:add", paths) as Promise<AddFilesResult>,
  getDroppedFilePaths: (files: File[]) => files.map((file) => webUtils.getPathForFile(file)).filter(Boolean),
  saveFile: (spaceId: string, id: string) =>
    ipcRenderer.invoke("files:save", spaceId, id) as Promise<{ saved: boolean; path?: string }>,
  speedTest: (spaceId: string) => ipcRenderer.invoke("network:speed-test", spaceId) as Promise<SpeedTestResult>,
  checkForUpdates: () => ipcRenderer.invoke("updates:check") as Promise<void>,
  downloadUpdate: () => ipcRenderer.invoke("updates:download") as Promise<void>,
  installUpdate: () => ipcRenderer.invoke("updates:install") as Promise<void>,
  removeFile: (id: string) => ipcRenderer.invoke("files:remove", id) as Promise<void>,
  openStorageFolder: () => ipcRenderer.invoke("storage:open") as Promise<void>,
  onFilesChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on("files:changed", listener);
    return () => ipcRenderer.off("files:changed", listener);
  },
  onSpacesChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on("spaces:changed", listener);
    return () => ipcRenderer.off("spaces:changed", listener);
  },
  onDownloadProgress: (callback: (progress: DownloadProgress) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, progress: DownloadProgress) => callback(progress);
    ipcRenderer.on("download:progress", listener);
    return () => ipcRenderer.off("download:progress", listener);
  },
  onUpdateState: (callback: (state: UpdateState) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: UpdateState) => callback(state);
    ipcRenderer.on("updates:state", listener);
    return () => ipcRenderer.off("updates:state", listener);
  }
};

contextBridge.exposeInMainWorld("obmenApi", api);
