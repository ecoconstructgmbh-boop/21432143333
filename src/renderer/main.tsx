import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  AddFilesResult,
  DownloadProgress,
  ServerStatus,
  SharedFile,
  SpaceInfo,
  SpeedTestResult,
  UpdateState
} from "../shared/types";
import "./styles.css";

type Notice = {
  tone: "success" | "error" | "info";
  text: string;
};

type ContextMenuState = {
  x: number;
  y: number;
  file: SharedFile;
};

function App(): React.ReactElement {
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [spaces, setSpaces] = useState<SpaceInfo[]>([]);
  const [activeSpaceId, setActiveSpaceId] = useState<string>("");
  const [files, setFiles] = useState<SharedFile[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [download, setDownload] = useState<DownloadProgress | null>(null);
  const [speedTest, setSpeedTest] = useState<SpeedTestResult | null>(null);
  const [updateState, setUpdateState] = useState<UpdateState>({ state: "idle" });
  const [isDragging, setIsDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testingSpeed, setTestingSpeed] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const userChoseSpace = useRef(false);

  const activeSpace = spaces.find((space) => space.id === activeSpaceId) ?? spaces[0] ?? null;
  const isLocalSpace = Boolean(activeSpace?.isLocal);

  const refreshSpaces = useCallback(async () => {
    const nextSpaces = await window.obmenApi.listSpaces();
    setSpaces(nextSpaces);
    setActiveSpaceId((current) => {
      if (userChoseSpace.current && current && nextSpaces.some((space) => space.id === current)) {
        return current;
      }
      return nextSpaces.find((space) => !space.isLocal)?.id ?? nextSpaces[0]?.id ?? "";
    });
  }, []);

  const refreshFiles = useCallback(async (spaceId: string) => {
    if (!spaceId) {
      setFiles([]);
      return;
    }

    try {
      setFiles(await window.obmenApi.listFiles(spaceId));
    } catch (error) {
      setFiles([]);
      setNotice({ tone: "error", text: error instanceof Error ? error.message : "Не удалось открыть пространство" });
    }
  }, []);

  const refreshAll = useCallback(async () => {
    const [nextStatus] = await Promise.all([
      window.obmenApi.getStatus(),
      refreshSpaces()
    ]);
    setStatus(nextStatus);
  }, [refreshSpaces]);

  useEffect(() => {
    void refreshAll();
    const unsubscribeFiles = window.obmenApi.onFilesChanged(() => {
      void refreshFiles(activeSpaceId);
    });
    const unsubscribeSpaces = window.obmenApi.onSpacesChanged(() => {
      void refreshSpaces();
    });
    const unsubscribeProgress = window.obmenApi.onDownloadProgress((progress) => {
      setDownload(progress);
    });
    const unsubscribeUpdates = window.obmenApi.onUpdateState((state) => {
      setUpdateState(state);
    });
    const interval = window.setInterval(() => {
      void refreshAll();
    }, 5000);
    return () => {
      unsubscribeFiles();
      unsubscribeSpaces();
      unsubscribeProgress();
      unsubscribeUpdates();
      window.clearInterval(interval);
    };
  }, [activeSpaceId, refreshAll, refreshFiles, refreshSpaces]);

  useEffect(() => {
    void refreshFiles(activeSpaceId);
    setSelectedId(null);
    setSpeedTest(null);
  }, [activeSpaceId, refreshFiles]);

  useEffect(() => {
    const closeMenu = () => setContextMenu(null);
    window.addEventListener("click", closeMenu);
    window.addEventListener("keydown", closeMenu);
    return () => {
      window.removeEventListener("click", closeMenu);
      window.removeEventListener("keydown", closeMenu);
    };
  }, []);

  const totalSize = useMemo(() => files.reduce((sum, file) => sum + file.size, 0), [files]);

  const handleAddResult = useCallback((result: AddFilesResult) => {
    if (result.added.length) {
      setNotice({ tone: "success", text: `Добавлено файлов: ${result.added.length}` });
      void refreshFiles(activeSpaceId);
      return;
    }

    if (result.failed.length) {
      setNotice({ tone: "error", text: result.failed.map((item) => `${item.path}: ${item.reason}`).join("; ") });
      return;
    }

    setNotice({ tone: "info", text: "Файлы не выбраны" });
  }, [activeSpaceId, refreshFiles]);

  const chooseFiles = useCallback(async () => {
    setBusy(true);
    try {
      handleAddResult(await window.obmenApi.chooseFiles());
    } finally {
      setBusy(false);
    }
  }, [handleAddResult]);

  const addDroppedFiles = useCallback(async (paths: string[]) => {
    if (!paths.length) {
      setNotice({ tone: "error", text: "Не удалось получить путь к файлам. Используйте кнопку выбора файлов." });
      return;
    }

    setBusy(true);
    try {
      handleAddResult(await window.obmenApi.addFiles(paths));
      const local = spaces.find((space) => space.isLocal);
      if (local) {
        setActiveSpaceId(local.id);
      }
    } finally {
      setBusy(false);
    }
  }, [handleAddResult, spaces]);

  const saveFile = useCallback(async (file: SharedFile) => {
    if (!activeSpace) {
      return;
    }

    setContextMenu(null);
    setBusy(true);
    setDownload(null);
    try {
      const result = await window.obmenApi.saveFile(activeSpace.id, file.id);
      if (result.saved) {
        setNotice({ tone: "success", text: `Файл сохранен: ${result.path}` });
      }
    } catch (error) {
      setNotice({ tone: "error", text: error instanceof Error ? error.message : "Не удалось скачать файл" });
    } finally {
      setBusy(false);
    }
  }, [activeSpace]);

  const removeFile = useCallback(async (file: SharedFile) => {
    if (!isLocalSpace) {
      setNotice({ tone: "info", text: "Удалять можно только файлы в вашем пространстве" });
      return;
    }

    setContextMenu(null);
    setBusy(true);
    try {
      await window.obmenApi.removeFile(file.id);
      setNotice({ tone: "info", text: "Файл удален из пространства" });
      await refreshFiles(activeSpaceId);
    } finally {
      setBusy(false);
    }
  }, [activeSpaceId, isLocalSpace, refreshFiles]);

  const copyAddress = useCallback(async () => {
    if (!activeSpace?.url) {
      return;
    }
    await navigator.clipboard.writeText(activeSpace.url);
    setNotice({ tone: "success", text: "Адрес пространства скопирован" });
  }, [activeSpace?.url]);

  const runSpeedTest = useCallback(async () => {
    if (!activeSpace) {
      return;
    }

    setTestingSpeed(true);
    setSpeedTest(null);
    try {
      setSpeedTest(await window.obmenApi.speedTest(activeSpace.id));
    } catch (error) {
      setNotice({ tone: "error", text: error instanceof Error ? error.message : "Не удалось выполнить тест скорости" });
    } finally {
      setTestingSpeed(false);
    }
  }, [activeSpace]);

  return (
    <main
      className={isDragging ? "explorer dragging" : "explorer"}
      onContextMenu={(event) => {
        if ((event.target as HTMLElement).closest(".file-tile")) {
          return;
        }
        event.preventDefault();
      }}
      onDragOver={(event) => {
        event.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(event) => {
        event.preventDefault();
        setIsDragging(false);
        const paths = window.obmenApi.getDroppedFilePaths(Array.from(event.dataTransfer.files));
        void addDroppedFiles(paths);
      }}
    >
      <aside className="sidebar">
        <div className="sidebar-title">Пространства</div>
        {spaces.map((space) => (
          <button
            className={space.id === activeSpaceId ? "nav-item active" : "nav-item"}
            key={space.id}
            type="button"
            onClick={() => {
              userChoseSpace.current = true;
              setActiveSpaceId(space.id);
            }}
          >
            <span className={space.isLocal ? "folder-mini" : "folder-mini remote"} />
            <span>{space.name}</span>
          </button>
        ))}
        <div className="sidebar-note">
          {spaces.filter((space) => !space.isLocal).length
            ? "Найденные ПК открываются без кода."
            : "Запустите приложение на другом ПК в этой же Wi-Fi сети."}
        </div>
      </aside>

      <section className="content">
        <header className="addressbar">
          <div className="address-controls">
            <button type="button" aria-label="Назад">←</button>
            <button type="button" aria-label="Вперед">→</button>
            <button type="button" aria-label="Обновить" onClick={() => void refreshAll()}>↻</button>
          </div>
          <div className="pathbox">
            <span>Обмен по Wi-Fi</span>
            <span>›</span>
            <strong>{activeSpace?.name ?? "Поиск пространства"}</strong>
          </div>
          <div className={status?.running ? "server-state online" : "server-state"}>
            {status?.running ? "Online" : "Offline"}
          </div>
        </header>

        <div className="commandbar">
          <button type="button" onClick={chooseFiles} disabled={busy}>+ Добавить в мое</button>
          <button type="button" onClick={copyAddress} disabled={!activeSpace?.url}>Адрес</button>
          <button type="button" onClick={runSpeedTest} disabled={!activeSpace || testingSpeed}>
            {testingSpeed ? "Тест..." : "Тест скорости"}
          </button>
          <div className="spacer" />
          <span>{files.length} файлов</span>
          <span>{formatSize(totalSize)}</span>
        </div>

        <UpdateBanner state={updateState} />
        {status?.warning ? <div className="warning">{status.warning}</div> : null}
        {notice ? <div className={`notice ${notice.tone}`}>{notice.text}</div> : null}
        {download ? <DownloadBar progress={download} /> : null}
        {speedTest ? <SpeedTestBar result={speedTest} /> : null}

        <section className="workspace-title">
          <div>
            <h1>{activeSpace?.name ?? "Поиск пространства"}</h1>
            <p>
              {activeSpace?.isLocal
                ? "Ваше пространство хранится в LOCALAPPDATA. Перетащите сюда файлы, и коллеги увидят их автоматически."
                : activeSpace
                  ? `${activeSpace.host} · доступ без кода`
                  : "Идет поиск приложений в локальной сети"}
            </p>
          </div>
        </section>

        <section className="file-space" aria-label="Файлы в пространстве">
          {files.length === 0 ? (
            <button
              className="empty-space"
              type="button"
              onClick={isLocalSpace ? chooseFiles : undefined}
            >
              <span className="folder-large" />
              <strong>{activeSpace?.isLocal ? "Перетащите файл сюда" : "В этом пространстве пока нет файлов"}</strong>
              <span>
                {activeSpace?.isLocal
                  ? "Он появится у всех, у кого запущено приложение в этой сети."
                  : "Когда владелец добавит файл, он появится здесь автоматически."}
              </span>
            </button>
          ) : (
            <div className="tile-grid">
              {files.map((file) => (
                <button
                  className={selectedId === file.id ? "file-tile selected" : "file-tile"}
                  key={file.id}
                  type="button"
                  title={`${file.originalName}\n${formatSize(file.size)}`}
                  onClick={() => setSelectedId(file.id)}
                  onDoubleClick={() => void saveFile(file)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setSelectedId(file.id);
                    setContextMenu({ x: event.clientX, y: event.clientY, file });
                  }}
                >
                  <FileIcon name={file.originalName} />
                  <span>{file.originalName}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      </section>

      <aside className="details">
        {selectedId ? (
          <FileDetails
            canRemove={isLocalSpace}
            file={files.find((file) => file.id === selectedId) ?? null}
            onSave={saveFile}
            onRemove={removeFile}
          />
        ) : (
          <div className="details-empty">
            <span className="folder-large small" />
            <strong>Выберите файл</strong>
            <span>ПКМ по файлу откроет меню со скачиванием.</span>
          </div>
        )}
      </aside>

      {contextMenu ? (
        <div className="context-menu" style={{ left: contextMenu.x, top: contextMenu.y }}>
          <button type="button" onClick={() => void saveFile(contextMenu.file)}>Скачать</button>
          <button type="button" onClick={copyAddress}>Копировать адрес пространства</button>
          {isLocalSpace ? (
            <>
              <div className="menu-separator" />
              <button type="button" className="danger-text" onClick={() => void removeFile(contextMenu.file)}>Удалить из пространства</button>
            </>
          ) : null}
        </div>
      ) : null}
    </main>
  );
}

function UpdateBanner({ state }: { state: UpdateState }): React.ReactElement | null {
  if (state.state === "idle" || state.state === "not-available") {
    return null;
  }

  if (state.state === "checking") {
    return (
      <div className="update-banner">
        <strong>Проверяем обновления</strong>
        <span>Приложение ищет новую версию в GitHub Releases.</span>
      </div>
    );
  }

  if (state.state === "available") {
    return (
      <div className="update-banner">
        <div>
          <strong>Доступно обновление {state.version}</strong>
          <span>Можно скачать его сейчас и установить без ручной загрузки.</span>
        </div>
        <button type="button" onClick={() => void window.obmenApi.downloadUpdate()}>Скачать</button>
      </div>
    );
  }

  if (state.state === "downloading") {
    return (
      <div className="update-banner">
        <div>
          <strong>Скачивается обновление{state.version ? ` ${state.version}` : ""}</strong>
          <span>{Math.round(state.percent)}% · {formatSpeed(state.bytesPerSecond)}</span>
        </div>
        <div className="update-progress">
          <span style={{ width: `${Math.min(100, state.percent)}%` }} />
        </div>
      </div>
    );
  }

  if (state.state === "downloaded") {
    return (
      <div className="update-banner ready">
        <div>
          <strong>Обновление {state.version} готово</strong>
          <span>Установите его и приложение перезапустится.</span>
        </div>
        <button type="button" onClick={() => void window.obmenApi.installUpdate()}>Установить и перезапустить</button>
      </div>
    );
  }

  return (
    <div className="update-banner error">
      <div>
        <strong>Не удалось проверить обновление</strong>
        <span>{state.message}</span>
      </div>
      <button type="button" onClick={() => void window.obmenApi.checkForUpdates()}>Повторить</button>
    </div>
  );
}

function DownloadBar({ progress }: { progress: DownloadProgress }): React.ReactElement {
  const percent = progress.totalBytes > 0
    ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
    : 0;
  return (
    <div className="transfer-panel">
      <div>
        <strong>{progress.done ? "Скачивание завершено" : `Скачивание: ${progress.fileName}`}</strong>
        <span>
          {formatSize(progress.receivedBytes)} / {formatSize(progress.totalBytes)} · {formatSpeed(progress.bytesPerSecond)}
        </span>
      </div>
      <div className="progress-track">
        <span style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

function SpeedTestBar({ result }: { result: SpeedTestResult }): React.ReactElement {
  return (
    <div className="transfer-panel">
      <div>
        <strong>Тест скорости завершен</strong>
        <span>
          {formatNumber(result.megabytesPerSecond)} МБ/с · {formatNumber(result.megabitsPerSecond)} Мбит/с
        </span>
      </div>
    </div>
  );
}

function FileDetails({
  file,
  canRemove,
  onSave,
  onRemove
}: {
  file: SharedFile | null;
  canRemove: boolean;
  onSave: (file: SharedFile) => Promise<void>;
  onRemove: (file: SharedFile) => Promise<void>;
}): React.ReactElement {
  if (!file) {
    return <div className="details-empty">Файл не найден</div>;
  }

  return (
    <div className="details-card">
      <FileIcon name={file.originalName} large />
      <h2>{file.originalName}</h2>
      <dl>
        <div>
          <dt>Тип</dt>
          <dd>{extensionLabel(file.originalName)}</dd>
        </div>
        <div>
          <dt>Размер</dt>
          <dd>{formatSize(file.size)}</dd>
        </div>
        <div>
          <dt>Добавлен</dt>
          <dd>{new Date(file.addedAt).toLocaleString("ru-RU")}</dd>
        </div>
      </dl>
      <button type="button" className="primary" onClick={() => void onSave(file)}>Скачать</button>
      {canRemove ? (
        <button type="button" className="danger-outline" onClick={() => void onRemove(file)}>Удалить</button>
      ) : null}
    </div>
  );
}

function FileIcon({ name, large = false }: { name: string; large?: boolean }): React.ReactElement {
  const ext = getExtension(name).slice(0, 4).toUpperCase() || "FILE";
  return (
    <span className={large ? "file-icon large" : "file-icon"}>
      <span className="paper-corner" />
      <strong>{ext}</strong>
    </span>
  );
}

function extensionLabel(name: string): string {
  const ext = getExtension(name);
  return ext ? `${ext.toUpperCase()} файл` : "Файл";
}

function getExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index > -1 ? name.slice(index + 1) : "";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} Б`;
  }

  const units = ["КБ", "МБ", "ГБ", "ТБ", "ПБ"];
  let value = bytes;
  let unit = "Б";

  for (const nextUnit of units) {
    value /= 1024;
    unit = nextUnit;
    if (value < 1024) {
      break;
    }
  }

  return `${formatNumber(value)} ${unit}`;
}

function formatSpeed(bytesPerSecond: number): string {
  return `${formatSize(bytesPerSecond)}/с`;
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(value);
}

createRoot(document.getElementById("root")!).render(<App />);
