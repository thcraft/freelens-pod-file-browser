import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type PartialDownload, PartialDownloads } from "./partial-downloads";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "partial-downloads-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function record(name: string): PartialDownload {
  return {
    localPath: path.join(dir, name),
    partPath: path.join(dir, `${name}.part`),
    clusterId: "cluster",
    namespace: "n",
    pod: "p",
    container: "c",
    remotePath: `/var/${name}`,
    size: 100,
    modified: 1700000000,
  };
}

describe("PartialDownloads", () => {
  it("keeps the records in its file, for another instance after a restart", async () => {
    const file = path.join(dir, "partial-downloads.json");
    const app = record("app.dmg");
    writeFileSync(app.partPath, "x");
    await new PartialDownloads(file).set(app);

    expect(await new PartialDownloads(file).get(app.localPath)).toEqual(app);
  });

  it("forgets a record whose part file is gone", async () => {
    const file = path.join(dir, "partial-downloads.json");
    const app = record("app.dmg");
    const partials = new PartialDownloads(file);
    await partials.set(app);

    expect(await partials.get(app.localPath)).toBeUndefined();
    expect(await new PartialDownloads(file).get(app.localPath)).toBeUndefined();
  });

  it("starts empty when its file cannot be read", async () => {
    const file = path.join(dir, "partial-downloads.json");
    writeFileSync(file, "{ not json");

    expect(await new PartialDownloads(file).get(path.join(dir, "app.dmg"))).toBeUndefined();
  });
});
