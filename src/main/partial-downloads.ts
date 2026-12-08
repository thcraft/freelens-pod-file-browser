import { readFile, rename, stat, writeFile } from "node:fs/promises";

/** The part file that a download of a file left, and the file in the container it is part of. */
export interface PartialDownload {
  /** The local file the download goes to; the part file is renamed to it once complete. */
  localPath: string;
  partPath: string;
  clusterId: string;
  namespace: string;
  pod: string;
  container: string;
  remotePath: string;
  size: number;
  /** Seconds since the epoch; missing when the container has no stat. */
  modified?: number;
}

function isPartialDownload(value: unknown): value is PartialDownload {
  const record = value as Partial<PartialDownload> | null;
  return (
    typeof record === "object" &&
    record !== null &&
    typeof record.localPath === "string" &&
    typeof record.partPath === "string" &&
    typeof record.clusterId === "string" &&
    typeof record.namespace === "string" &&
    typeof record.pod === "string" &&
    typeof record.container === "string" &&
    typeof record.remotePath === "string" &&
    typeof record.size === "number" &&
    (record.modified === undefined || typeof record.modified === "number")
  );
}

/**
 * The part files of downloads that did not finish, by the local file they go to, kept in a JSON file so that a
 * download can be resumed after Freelens restarts; without a file, for the life of the process only.
 */
export class PartialDownloads {
  private records?: Promise<Map<string, PartialDownload>>;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly file?: string) {}

  private load() {
    this.records ??= (async () => {
      const records = new Map<string, PartialDownload>();
      if (this.file) {
        try {
          const saved: unknown = JSON.parse(await readFile(this.file, "utf8"));
          for (const record of Array.isArray(saved) ? saved : []) {
            if (isPartialDownload(record)) {
              records.set(record.localPath, record);
            }
          }
        } catch {
          // No file yet, or one that cannot be read: no download to resume.
        }
      }
      return records;
    })();
    return this.records;
  }

  /** The record of `localPath`, when its part file still exists. */
  async get(localPath: string): Promise<PartialDownload | undefined> {
    const record = (await this.load()).get(localPath);
    if (!record) {
      return undefined;
    }
    const exists = await stat(record.partPath).then(
      (info) => info.isFile(),
      () => false,
    );
    if (!exists) {
      await this.delete(localPath);
      return undefined;
    }
    return record;
  }

  async set(record: PartialDownload) {
    (await this.load()).set(record.localPath, record);
    await this.save();
  }

  async delete(localPath: string) {
    if ((await this.load()).delete(localPath)) {
      await this.save();
    }
  }

  // One write at a time, each of the whole list, into a temporary file renamed over the file.
  private async save() {
    const file = this.file;
    if (!file) {
      return;
    }
    const records = await this.load();
    const write = async () => {
      const temporary = `${file}.tmp`;
      await writeFile(temporary, JSON.stringify([...records.values()], null, 2));
      await rename(temporary, file);
    };
    this.saving = this.saving.then(write, write);
    await this.saving;
  }
}
