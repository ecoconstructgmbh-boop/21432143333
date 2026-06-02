import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import initSqlJs, { Database, SqlJsStatic } from "sql.js";
import { SharedFile } from "../shared/types";

type StoredFileRow = {
  id: string;
  original_name: string;
  size: number;
  added_at: string;
  stored_path: string;
};

export type StoredFile = SharedFile & {
  storedPath: string;
};

export class FileStore {
  private db: Database;
  private readonly dbPath: string;

  private constructor(
    private readonly dataDir: string,
    private readonly filesDir: string,
    SQL: SqlJsStatic
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(filesDir, { recursive: true });
    this.dbPath = path.join(dataDir, "files.sqlite");
    this.db = fs.existsSync(this.dbPath)
      ? new SQL.Database(fs.readFileSync(this.dbPath))
      : new SQL.Database();
    this.db.run(`
      CREATE TABLE IF NOT EXISTS shared_files (
        id TEXT PRIMARY KEY,
        original_name TEXT NOT NULL,
        size INTEGER NOT NULL,
        added_at TEXT NOT NULL,
        stored_path TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shared_files_added_at
        ON shared_files(added_at DESC);
    `);
    this.persist();
  }

  static async create(dataDir: string, filesDir: string): Promise<FileStore> {
    const SQL = await initSqlJs({
      locateFile: (file) => require.resolve(`sql.js/dist/${file}`)
    });
    return new FileStore(dataDir, filesDir, SQL);
  }

  list(): StoredFile[] {
    const rows = this.selectRows(
      "SELECT id, original_name, size, added_at, stored_path FROM shared_files ORDER BY added_at DESC"
    );

    return rows.map((row) => ({
      id: row.id,
      originalName: row.original_name,
      size: row.size,
      addedAt: row.added_at,
      storedPath: row.stored_path
    }));
  }

  get(id: string): StoredFile | null {
    const row = this.selectRows(
      "SELECT id, original_name, size, added_at, stored_path FROM shared_files WHERE id = ?",
      [id]
    )[0];

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      originalName: row.original_name,
      size: row.size,
      addedAt: row.added_at,
      storedPath: row.stored_path
    };
  }

  async addMany(sourcePaths: string[]): Promise<{ added: StoredFile[]; failed: Array<{ path: string; reason: string }> }> {
    const added: StoredFile[] = [];
    const failed: Array<{ path: string; reason: string }> = [];

    for (const sourcePath of sourcePaths) {
      try {
        const stat = await fs.promises.stat(sourcePath);
        if (!stat.isFile()) {
          failed.push({ path: sourcePath, reason: "Можно добавлять только файлы" });
          continue;
        }

        const id = crypto.randomUUID();
        const originalName = path.basename(sourcePath);
        const safeStoredName = `${id}${path.extname(originalName)}`;
        const storedPath = path.join(this.filesDir, safeStoredName);

        await fs.promises.copyFile(sourcePath, storedPath, fs.constants.COPYFILE_EXCL);
        const copiedStat = await fs.promises.stat(storedPath);
        const addedAt = new Date().toISOString();

        this.db.run(
          "INSERT INTO shared_files (id, original_name, size, added_at, stored_path) VALUES (?, ?, ?, ?, ?)",
          [id, originalName, copiedStat.size, addedAt, storedPath]
        );
        this.persist();

        added.push({ id, originalName, size: copiedStat.size, addedAt, storedPath });
      } catch (error) {
        failed.push({ path: sourcePath, reason: formatFileError(error) });
      }
    }

    return { added, failed };
  }

  async remove(id: string): Promise<void> {
    const file = this.get(id);
    if (!file) {
      return;
    }

    this.db.run("DELETE FROM shared_files WHERE id = ?", [id]);
    this.persist();
    await fs.promises.rm(file.storedPath, { force: true });
  }

  publicFile(file: StoredFile): SharedFile {
    return {
      id: file.id,
      originalName: file.originalName,
      size: file.size,
      addedAt: file.addedAt
    };
  }

  private selectRows(sql: string, params: Array<string | number> = []): StoredFileRow[] {
    const statement = this.db.prepare(sql, params);
    const rows: StoredFileRow[] = [];
    try {
      while (statement.step()) {
        rows.push(statement.getAsObject() as unknown as StoredFileRow);
      }
    } finally {
      statement.free();
    }
    return rows;
  }

  private persist(): void {
    fs.writeFileSync(this.dbPath, Buffer.from(this.db.export()));
  }
}

function formatFileError(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = String((error as { code: unknown }).code);
    if (code === "ENOSPC") {
      return "Недостаточно места на диске";
    }
    if (code === "EACCES" || code === "EPERM") {
      return "Нет прав доступа к файлу";
    }
  }

  return error instanceof Error ? error.message : "Неизвестная ошибка";
}
