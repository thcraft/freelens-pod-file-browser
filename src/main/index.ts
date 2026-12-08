import { access } from "node:fs/promises";
import path from "node:path";
import { Main } from "@freelensapp/extensions";
import {
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
  type MessageBoxOptions,
  type OpenDialogOptions,
  type SaveDialogOptions,
} from "electron";
import {
  type DownloadItem,
  type DownloadResult,
  type FileAttributes,
  IpcChannel,
  type IpcResult,
  isTextEncoding,
  joinPath,
  type LocalFile,
  type PodTarget,
  type TransferProgressEvent,
  type UploadResult,
} from "../common/protocol";
import { SettingsStore } from "../common/settings-store";
import { TransferCancelled } from "./kubectl";
import { localNameFor } from "./local-names";
import { type PartialDownload, PartialDownloads } from "./partial-downloads";
import { PodFileSystem, type ResumeChoice } from "./pod-fs";
import { UpdateChecker } from "./update-check";

class PodFilesIpc extends Main.Ipc {}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function windowOf(event: IpcMainInvokeEvent) {
  return BrowserWindow.fromWebContents(event.sender) ?? undefined;
}

function showOpenDialog(event: IpcMainInvokeEvent, options: OpenDialogOptions) {
  const window = windowOf(event);
  return window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options);
}

function showSaveDialog(event: IpcMainInvokeEvent, options: SaveDialogOptions) {
  const window = windowOf(event);
  return window ? dialog.showSaveDialog(window, options) : dialog.showSaveDialog(options);
}

function showMessageBox(event: IpcMainInvokeEvent, options: MessageBoxOptions) {
  const window = windowOf(event);
  return window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options);
}

function formatMiB(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function askResume(event: IpcMainInvokeEvent, partial: PartialDownload, done: number): Promise<ResumeChoice> {
  const choices: ResumeChoice[] = ["resume", "restart", "cancel"];
  const { response } = await showMessageBox(event, {
    type: "question",
    title: "Resume the download?",
    message: `${path.basename(partial.localPath)} is partly downloaded`,
    detail:
      `${formatMiB(done)} of ${formatMiB(partial.size)} of ${partial.remotePath} (pod ${partial.pod}) are in ` +
      `${partial.partPath}. Resume the download, or download the whole file again?`,
    buttons: ["Resume", "Start over", "Cancel"],
    defaultId: 0,
    cancelId: 2,
    noLink: true,
  });
  return choices[response] ?? "cancel";
}

/** The result of a transfer that the user cancelled, or the error of one that failed. */
function cancelledOr<R>(error: unknown, result: R): R {
  if (error instanceof TransferCancelled) {
    return result;
  }
  throw error;
}

async function exists(file: string) {
  return access(file).then(
    () => true,
    () => false,
  );
}

async function uniqueLocalPath(directory: string, name: string) {
  const extension = name.endsWith(".tar.gz") ? ".tar.gz" : path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  let candidate = path.join(directory, name);
  for (let i = 1; await exists(candidate); i++) {
    candidate = path.join(directory, `${stem} (${i})${extension}`);
  }
  return candidate;
}

export default class PodFileBrowserMain extends Main.LensExtension {
  private updates?: UpdateChecker;

  async onDeactivate() {
    this.updates?.stop();
  }

  async onActivate() {
    const settings = SettingsStore.getInstanceOrCreate<SettingsStore>();
    settings.loadExtension(this);
    this.updates?.stop();
    const updates = new UpdateChecker(this.version, settings);
    this.updates = updates;
    updates.start();

    const partials = new PartialDownloads(path.join(await this.getExtensionFileFolder(), "partial-downloads.json"));
    const fs = new PodFileSystem(path.dirname(this.manifestPath), partials);
    // The local files the user chose in the upload dialog. Main uploads only those, so that the renderer cannot have
    // it read any other file of the user's.
    const pickedFiles = new Set<string>();
    const ipc = PodFilesIpc.createInstance(this);

    // The running transfers, by the id the renderer gave them, so that it can cancel them. A cancel that comes before
    // the transfer runs, while a dialog is open or between two dropped files, cancels it as it starts.
    const transfers = new Map<string, AbortController>();
    const cancelledEarly = new Set<string>();
    const track = async <R>(transferId: string, transfer: (signal: AbortSignal) => Promise<R>) => {
      const controller = new AbortController();
      if (cancelledEarly.delete(transferId)) {
        controller.abort();
      }
      transfers.set(transferId, controller);
      try {
        return await transfer(controller.signal);
      } finally {
        if (transfers.get(transferId) === controller) {
          transfers.delete(transferId);
        }
      }
    };
    const reportProgress = (transferId: string, remotePath: string) => (done: number, total: number) => {
      const progress: TransferProgressEvent = { id: transferId, path: remotePath, done, total };
      ipc.broadcast(IpcChannel.transferProgress, progress);
    };

    // Every handler answers with an IpcResult, so that the renderer gets the
    // message as it was thrown rather than wrapped by Electron.
    const handle = <A extends unknown[], R>(
      channel: string,
      handler: (event: IpcMainInvokeEvent, ...args: A) => Promise<R>,
    ) => {
      ipc.handle(channel, async (event, ...args): Promise<IpcResult<R>> => {
        try {
          return { ok: true, value: await handler(event, ...(args as A)) };
        } catch (error) {
          console.error(`[pod-file-browser] ${channel} failed:`, error);
          return { ok: false, error: toMessage(error) };
        }
      });
    };

    handle(IpcChannel.listDirectory, (_event, target: PodTarget, directory: string) =>
      fs.listDirectory(target, directory),
    );

    handle(IpcChannel.readFile, (_event, target: PodTarget, file: string, encoding: unknown) =>
      fs.readFile(target, file, isTextEncoding(encoding) ? encoding : undefined),
    );

    handle(
      IpcChannel.writeFile,
      async (_event, target: PodTarget, file: string, content: string, encoding: unknown) => {
        if (!isTextEncoding(encoding)) {
          throw new Error(`Unknown encoding ${String(encoding)}`);
        }
        await fs.writeText(target, file, content, encoding);
      },
    );

    handle(
      IpcChannel.uploadData,
      (_event, target: PodTarget, file: string, data: Uint8Array, transferId: string): Promise<UploadResult> =>
        track(transferId, (signal) =>
          fs.uploadBytes(target, file, data, { onProgress: reportProgress(transferId, file), signal }),
        ).then(
          () => ({ uploaded: [file] }),
          (error: unknown) => cancelledOr(error, { uploaded: [], cancelled: true }),
        ),
    );

    handle(IpcChannel.cancelTransfer, async (_event, transferId: string) => {
      const running = transfers.get(transferId);
      if (running) {
        running.abort();
      } else {
        cancelledEarly.add(transferId);
      }
    });

    handle(IpcChannel.createFile, (_event, target: PodTarget, file: string) => fs.createFile(target, file));

    handle(IpcChannel.makeDirectory, (_event, target: PodTarget, directory: string) =>
      fs.makeDirectory(target, directory),
    );

    handle(IpcChannel.rename, (_event, target: PodTarget, from: string, to: string) => fs.rename(target, from, to));

    handle(IpcChannel.remove, (_event, target: PodTarget, paths: string[]) => fs.remove(target, paths));

    handle(IpcChannel.setAttributes, (_event, target: PodTarget, paths: string[], attributes: FileAttributes) =>
      fs.setAttributes(target, paths, attributes),
    );

    handle(IpcChannel.updateStatus, async () => updates.status());

    handle(IpcChannel.checkForUpdates, () => updates.check());

    handle(IpcChannel.installUpdate, () => updates.install());

    handle(IpcChannel.pickUploadFiles, async (event): Promise<LocalFile[]> => {
      const result = await showOpenDialog(event, {
        title: "Upload files to the container",
        properties: ["openFile", "multiSelections"],
      });
      if (result.canceled) {
        return [];
      }
      for (const file of result.filePaths) {
        pickedFiles.add(file);
      }
      return result.filePaths.map((file) => ({ path: file, name: path.basename(file) }));
    });

    handle(
      IpcChannel.uploadFiles,
      async (
        _event,
        target: PodTarget,
        directory: string,
        files: string[],
        transferId: string,
      ): Promise<UploadResult> => {
        const unpicked = files.find((file) => !pickedFiles.has(file));
        if (unpicked !== undefined) {
          throw new Error(`${unpicked} was not chosen in the upload dialog`);
        }
        const uploaded: string[] = [];
        try {
          await track(transferId, async (signal) => {
            for (const file of files) {
              pickedFiles.delete(file);
              const remotePath = joinPath(directory, path.basename(file));
              await fs.uploadLocalFile(target, file, remotePath, {
                onProgress: reportProgress(transferId, remotePath),
                signal,
              });
              uploaded.push(remotePath);
            }
          });
        } catch (error) {
          return cancelledOr(error, { uploaded, cancelled: true });
        }
        return { uploaded };
      },
    );

    handle(
      IpcChannel.download,
      async (event, target: PodTarget, items: DownloadItem[], transferId: string): Promise<DownloadResult> => {
        const download = (item: DownloadItem, localPath: string, signal: AbortSignal) =>
          item.isDirectory
            ? fs.downloadDirectory(target, item.path, localPath, signal)
            : fs.downloadFile(target, item.path, localPath, {
                onProgress: reportProgress(transferId, item.path),
                signal,
                askResume: (partial, done) => askResume(event, partial, done),
              });

        if (items.length === 1) {
          const [item] = items;
          const result = await showSaveDialog(event, {
            title: item.isDirectory ? `Save ${item.path} as a .tar.gz archive` : `Save ${item.path}`,
            defaultPath: localNameFor(item),
          });
          const filePath = result.filePath;
          if (result.canceled || !filePath) {
            return { saved: [] };
          }
          try {
            await track(transferId, (signal) => download(item, filePath, signal));
          } catch (error) {
            return cancelledOr(error, { saved: [], cancelled: true });
          }
          return { saved: [filePath] };
        }

        const result = await showOpenDialog(event, {
          title: `Save ${items.length} items to a folder`,
          properties: ["openDirectory", "createDirectory"],
        });
        if (result.canceled || result.filePaths.length === 0) {
          return { saved: [] };
        }
        const saved: string[] = [];
        try {
          await track(transferId, async (signal) => {
            for (const item of items) {
              const localPath = await uniqueLocalPath(result.filePaths[0], localNameFor(item));
              await download(item, localPath, signal);
              saved.push(localPath);
            }
          });
        } catch (error) {
          return cancelledOr(error, { saved, cancelled: true });
        }
        return { saved };
      },
    );
  }
}
