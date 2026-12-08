import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Readable } from "node:stream";

import type { RunOptions, RunResult } from "./kubectl";

// The container: one file to download, read by FILE_INFO_SCRIPT (size, "dd" and the time of its last change) and
// CHUNK_SCRIPT (blocks of 64 KiB), and one target to upload to, through a temporary file that UPLOAD_BEGIN_SCRIPT
// creates, UPLOAD_CHUNK_SCRIPT fills and UPLOAD_COMMIT_SCRIPT writes into the target, or through WRITE_SCRIPT. The
// fake kubectl answers all of them from memory and can break the WebSocket stream of chosen calls, as a proxy does.
const BLOCK = 64 * 1024;
const MiB = 1024 * 1024;
type CallKind = "info" | "chunk" | "begin" | "write-chunk" | "commit" | "abort" | "write";
let file = Buffer.alloc(0);
let modified = "1700000000";
let hasDd = true;
let staged: Buffer | undefined;
let uploaded: Buffer | undefined;
let breakCalls = new Set<number>();
let calls: { kind: CallKind; websockets: boolean | undefined }[] = [];
// Called before the fake kubectl answers, with the index of the call.
let beforeCall: (index: number) => void = () => {};

const broken: RunResult = {
  stdout: Buffer.alloc(0),
  stderr:
    'E1109 v2.go:167] "Unhandled Error" err="read message: %!w(<nil>)"\nerror: error reading from error stream: read message: %!w(<nil>)',
  code: 1,
};

async function readInput(input: RunOptions["input"]) {
  if (input === undefined || input instanceof Uint8Array) {
    return Buffer.from(input ?? []);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of input as Readable) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function kindOf(script: string): CallKind {
  if (script.includes("stat -c %Y")) {
    return "info";
  }
  if (script.startsWith("dd if=")) {
    return "chunk";
  }
  if (script.includes("mktemp") && script.includes("command -v dd")) {
    return "begin";
  }
  if (script.includes("dd of=")) {
    return "write-chunk";
  }
  if (script.includes("t=$1; f=$2; n=$3")) {
    return "commit";
  }
  if (script.startsWith("rm -f")) {
    return "abort";
  }
  return "write";
}

vi.mock("./kubectl", async (importOriginal) => {
  const original = await importOriginal<typeof import("./kubectl")>();
  return {
    ...original,
    runKubectl: vi.fn(async (_clusterId: string, args: string[], options: RunOptions): Promise<RunResult> => {
      const script = args[args.indexOf("-c") + 1];
      const params = args.slice(args.indexOf("-c") + 3);
      const index = calls.length;
      const kind = kindOf(script);
      calls.push({ kind, websockets: options.websockets });
      beforeCall(index);
      if (options.signal?.aborted) {
        throw new original.TransferCancelled();
      }
      const input = await readInput(options.input);
      if (breakCalls.has(index)) {
        return broken;
      }
      const ok = (stdout: Buffer | string = "") => ({ stdout: Buffer.from(stdout), stderr: "", code: 0 });
      switch (kind) {
        case "info":
          return ok(`${file.length} ${hasDd ? "dd" : "-"} ${modified}\n`);
        case "chunk": {
          const [skip, count] = params.slice(-2).map(Number);
          return ok(file.subarray(skip * BLOCK, (skip + count) * BLOCK));
        }
        case "begin":
          if (!hasDd) {
            return ok();
          }
          staged = Buffer.alloc(0);
          return ok("/var/.pod-file-browser.AbC123\n");
        case "write-chunk": {
          const [, block, expected] = params;
          staged = Buffer.concat([(staged ?? Buffer.alloc(0)).subarray(0, Number(block) * BLOCK), input]);
          return staged.length === Number(expected) ? ok() : { stdout: Buffer.alloc(0), stderr: "short", code: 6 };
        }
        case "commit":
          uploaded = staged;
          staged = undefined;
          return ok();
        case "abort":
          staged = undefined;
          return ok();
        case "write":
          uploaded = input;
          return ok();
      }
    }),
  };
});

const { PodFileSystem } = await import("./pod-fs");
const kubectl = await import("./kubectl");

let dir: string;
let cluster = 0;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "pod-fs-download-"));
  // A cluster of its own for every test, so that the SPDY the module remembers does not carry over.
  cluster++;
  breakCalls = new Set();
  calls = [];
  beforeCall = () => {};
  modified = "1700000000";
  hasDd = true;
  staged = undefined;
  uploaded = undefined;
  file = Buffer.from(Array.from({ length: 20 * MiB + 123 }, (_, i) => (i * 31 + 7) % 251));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function target() {
  return { clusterId: `cluster-${cluster}`, namespace: "n", pod: "p", container: "c" };
}

// Breaks every call from the given one on, until the test sets breakCalls again.
function breakFrom(index: number) {
  breakCalls = new Set(Array.from({ length: 50 }, (_, i) => i + index));
}

describe("PodFileSystem.downloadFile", () => {
  it("downloads a large file in chunks of 8 MiB and reports the progress", async () => {
    const local = path.join(dir, "app.dmg");
    const progress: number[] = [];

    await new PodFileSystem(".").downloadFile(target(), "/var/app.dmg", local, {
      onProgress: (done) => progress.push(done),
    });

    expect(readFileSync(local).equals(file)).toBe(true);
    expect(calls.map((call) => call.kind)).toEqual(["info", "chunk", "chunk", "chunk"]);
    expect(progress).toEqual([0, 8 * MiB, 16 * MiB, file.length]);
    expect(readdirSync(dir)).toEqual(["app.dmg"]);
  });

  it("reads a chunk again over SPDY when its WebSocket stream breaks off, and keeps SPDY for the cluster", async () => {
    const local = path.join(dir, "app.dmg");
    breakCalls = new Set([2]);

    await new PodFileSystem(".").downloadFile(target(), "/var/app.dmg", local);

    expect(readFileSync(local).equals(file)).toBe(true);
    expect(calls.map((call) => call.websockets)).toEqual([undefined, undefined, undefined, false, undefined]);
    expect(kubectl.prefersSpdy(target().clusterId)).toBe(true);
  });

  it("keeps the part of a file whose chunk failed every time, and resumes it when asked", async () => {
    const local = path.join(dir, "app.dmg");
    const fs = new PodFileSystem(".");
    breakFrom(2);

    await expect(fs.downloadFile(target(), "/var/app.dmg", local)).rejects.toThrow(/error reading from error stream/);
    expect(readdirSync(dir)).toEqual(["app.dmg.part"]);
    expect(statSync(path.join(dir, "app.dmg.part")).size).toBe(8 * MiB);

    breakCalls = new Set();
    calls = [];
    const askResume = vi.fn(async () => "resume" as const);
    const progress: number[] = [];
    await fs.downloadFile(target(), "/var/app.dmg", local, { askResume, onProgress: (done) => progress.push(done) });

    expect(askResume).toHaveBeenCalledWith(expect.objectContaining({ remotePath: "/var/app.dmg" }), 8 * MiB);
    expect(readFileSync(local).equals(file)).toBe(true);
    // The info, the last block of the part file to compare, and the two chunks that were missing.
    expect(calls.map((call) => call.kind)).toEqual(["info", "chunk", "chunk", "chunk"]);
    expect(progress).toEqual([8 * MiB, 16 * MiB, file.length]);
    expect(readdirSync(dir)).toEqual(["app.dmg"]);
  });

  it("starts over when asked to", async () => {
    const local = path.join(dir, "app.dmg");
    const fs = new PodFileSystem(".");
    breakFrom(2);
    await expect(fs.downloadFile(target(), "/var/app.dmg", local)).rejects.toThrow();

    breakCalls = new Set();
    calls = [];
    await fs.downloadFile(target(), "/var/app.dmg", local, { askResume: async () => "restart" });

    expect(readFileSync(local).equals(file)).toBe(true);
    expect(calls.map((call) => call.kind)).toEqual(["info", "chunk", "chunk", "chunk"]);
    expect(readdirSync(dir)).toEqual(["app.dmg"]);
  });

  it("starts over without asking when the file in the container changed since", async () => {
    const local = path.join(dir, "app.dmg");
    const fs = new PodFileSystem(".");
    breakFrom(2);
    await expect(fs.downloadFile(target(), "/var/app.dmg", local)).rejects.toThrow();

    breakCalls = new Set();
    modified = "1700000999";
    const askResume = vi.fn(async () => "resume" as const);
    await fs.downloadFile(target(), "/var/app.dmg", local, { askResume });

    expect(askResume).not.toHaveBeenCalled();
    expect(readFileSync(local).equals(file)).toBe(true);
  });

  it("starts over when the part file does not match the file in the container", async () => {
    const local = path.join(dir, "app.dmg");
    const fs = new PodFileSystem(".");
    breakFrom(2);
    await expect(fs.downloadFile(target(), "/var/app.dmg", local)).rejects.toThrow();

    breakCalls = new Set();
    file = Buffer.from(file.map((byte) => byte ^ 0xff));
    await fs.downloadFile(target(), "/var/app.dmg", local, { askResume: async () => "resume" });

    expect(readFileSync(local).equals(file)).toBe(true);
  });

  it("leaves the part file as it is when the user cancels the question", async () => {
    const local = path.join(dir, "app.dmg");
    const fs = new PodFileSystem(".");
    breakFrom(2);
    await expect(fs.downloadFile(target(), "/var/app.dmg", local)).rejects.toThrow();

    breakCalls = new Set();
    await expect(
      fs.downloadFile(target(), "/var/app.dmg", local, { askResume: async () => "cancel" }),
    ).rejects.toBeInstanceOf(kubectl.TransferCancelled);

    expect(readdirSync(dir)).toEqual(["app.dmg.part"]);
    expect(statSync(path.join(dir, "app.dmg.part")).size).toBe(8 * MiB);
  });

  it("stops when cancelled and keeps what arrived for a resume", async () => {
    const local = path.join(dir, "app.dmg");
    const controller = new AbortController();
    beforeCall = (index) => index === 2 && controller.abort();

    await expect(
      new PodFileSystem(".").downloadFile(target(), "/var/app.dmg", local, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(kubectl.TransferCancelled);

    expect(calls.length).toBe(3);
    expect(readdirSync(dir)).toEqual(["app.dmg.part"]);
  });

  it("leaves nothing behind when not a whole block arrived", async () => {
    const local = path.join(dir, "app.dmg");
    breakFrom(1);

    await expect(new PodFileSystem(".").downloadFile(target(), "/var/app.dmg", local)).rejects.toThrow();

    expect(readdirSync(dir)).toEqual([]);
  });

  it("does not touch a part file that it did not write", async () => {
    const local = path.join(dir, "app.dmg");
    const foreign = path.join(dir, "app.dmg.part");
    await import("node:fs/promises").then((fs) => fs.writeFile(foreign, "someone else's"));

    await new PodFileSystem(".").downloadFile(target(), "/var/app.dmg", local);

    expect(readFileSync(foreign, "utf8")).toBe("someone else's");
    expect(readFileSync(local).equals(file)).toBe(true);
  });

  it("downloads an empty file", async () => {
    const local = path.join(dir, "empty");
    file = Buffer.alloc(0);

    await new PodFileSystem(".").downloadFile(target(), "/var/empty", local);

    expect(readFileSync(local).length).toBe(0);
    expect(calls.map((call) => call.kind)).toEqual(["info"]);
  });
});

describe("PodFileSystem.uploadBytes", () => {
  it("uploads in chunks of 8 MiB into a temporary file, writes it into the target and reports the progress", async () => {
    const progress: number[] = [];

    await new PodFileSystem(".").uploadBytes(target(), "/var/app.dmg", file, {
      onProgress: (done) => progress.push(done),
    });

    expect(uploaded?.equals(file)).toBe(true);
    expect(calls.map((call) => call.kind)).toEqual(["begin", "write-chunk", "write-chunk", "write-chunk", "commit"]);
    expect(progress).toEqual([0, 8 * MiB, 16 * MiB, file.length]);
  });

  it("writes a chunk again when its stream breaks off", async () => {
    breakCalls = new Set([2]);

    await new PodFileSystem(".").uploadBytes(target(), "/var/app.dmg", file);

    expect(uploaded?.equals(file)).toBe(true);
    expect(calls.map((call) => call.kind)).toEqual([
      "begin",
      "write-chunk",
      "write-chunk",
      "write-chunk",
      "write-chunk",
      "commit",
    ]);
  });

  it("removes the temporary file and leaves the target as it was when a chunk fails every time", async () => {
    breakFrom(2);
    const fs = new PodFileSystem(".");

    // The abort call breaks as well and is not waited for.
    await expect(fs.uploadBytes(target(), "/var/app.dmg", file)).rejects.toThrow(/error reading from error stream/);

    expect(uploaded).toBeUndefined();
    expect(calls.at(-1)?.kind).toBe("abort");
  });

  it("stops when cancelled and removes the temporary file", async () => {
    const controller = new AbortController();
    beforeCall = (index) => index === 2 && controller.abort();

    await expect(
      new PodFileSystem(".").uploadBytes(target(), "/var/app.dmg", file, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(kubectl.TransferCancelled);

    expect(uploaded).toBeUndefined();
    expect(staged).toBeUndefined();
    expect(calls.map((call) => call.kind)).toEqual(["begin", "write-chunk", "write-chunk", "abort"]);
  });

  it("uploads in one stream when the container has no dd", async () => {
    hasDd = false;
    const progress: number[] = [];

    await new PodFileSystem(".").uploadBytes(target(), "/var/app.dmg", file, {
      onProgress: (done) => progress.push(done),
    });

    expect(uploaded?.equals(file)).toBe(true);
    expect(calls.map((call) => call.kind)).toEqual(["begin", "write"]);
    expect(progress.at(0)).toBe(0);
    expect(progress.at(-1)).toBe(file.length);
  });

  it("uploads an empty file", async () => {
    await new PodFileSystem(".").uploadBytes(target(), "/var/empty", new Uint8Array());

    expect(uploaded?.length).toBe(0);
    expect(calls.map((call) => call.kind)).toEqual(["begin", "commit"]);
  });
});
