export type SharedFile = {
  id: string;
  originalName: string;
  size: number;
  addedAt: string;
};

export type ServerStatus = {
  running: boolean;
  port: number;
  lanIp: string;
  shareUrl: string;
  warning: string | null;
};

export type SpaceInfo = {
  id: string;
  name: string;
  url: string;
  host: string;
  isLocal: boolean;
  lastSeen?: number;
};

export type DownloadProgress = {
  fileId: string;
  fileName: string;
  receivedBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
  done: boolean;
};

export type SpeedTestResult = {
  bytes: number;
  milliseconds: number;
  megabytesPerSecond: number;
  megabitsPerSecond: number;
};

export type UpdateState =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available"; version: string }
  | { state: "not-available" }
  | { state: "downloading"; version?: string; percent: number; bytesPerSecond: number }
  | { state: "downloaded"; version: string }
  | { state: "error"; message: string };

export type AddFilesResult = {
  added: SharedFile[];
  failed: Array<{ path: string; reason: string }>;
};

export type AppApi = {
  getStatus: () => Promise<ServerStatus>;
  listSpaces: () => Promise<SpaceInfo[]>;
  listFiles: (spaceId: string) => Promise<SharedFile[]>;
  chooseFiles: () => Promise<AddFilesResult>;
  addFiles: (paths: string[]) => Promise<AddFilesResult>;
  getDroppedFilePaths: (files: File[]) => string[];
  saveFile: (spaceId: string, id: string) => Promise<{ saved: boolean; path?: string }>;
  speedTest: (spaceId: string) => Promise<SpeedTestResult>;
  checkForUpdates: () => Promise<void>;
  downloadUpdate: () => Promise<void>;
  installUpdate: () => Promise<void>;
  removeFile: (id: string) => Promise<void>;
  openStorageFolder: () => Promise<void>;
  onFilesChanged: (callback: () => void) => () => void;
  onSpacesChanged: (callback: () => void) => () => void;
  onDownloadProgress: (callback: (progress: DownloadProgress) => void) => () => void;
  onUpdateState: (callback: (state: UpdateState) => void) => () => void;
};
