import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  cleanupTemp,
  downloadToTemp,
  extractOutboundMedia,
  prepareInboundMedia,
  resolveAllowedLocalPath,
} from "../dist/media.js";
import { makeTempDir, sleep } from "./helpers.mjs";

const PUBLIC_RESOLVER = async () => [{ address: "93.184.216.34", family: 4 }];
const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function fakeFetch(bytes = PNG_BYTES, status = 200) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    return new Response(bytes, { status });
  };
  impl.calls = calls;
  return impl;
}

test("downloads media through the SSRF policy and writes a local file", async () => {
  const temp = await makeTempDir("media-");
  const fetchImpl = fakeFetch();
  try {
    const downloaded = await downloadToTemp(
      "https://media.example.com/a.png",
      temp.dir,
      undefined,
      {},
      { fetchImpl, resolve: PUBLIC_RESOLVER }
    );
    assert.ok(downloaded);
    assert.match(downloaded.path, /\.png$/);
    const bytes = await readFile(downloaded.path);
    assert.deepEqual(bytes, PNG_BYTES);
    assert.equal(fetchImpl.calls.length, 1);
  } finally {
    await temp.cleanup();
  }
});

test("prepareInboundMedia turns images into Pi image blocks", async () => {
  const temp = await makeTempDir("media-");
  try {
    const prepared = await prepareInboundMedia({
      mediaUrl: "https://media.example.com/pic.png",
      payloadType: 3,
      downloadDir: temp.dir,
      policy: {},
      fetchImpl: fakeFetch(),
      resolve: PUBLIC_RESOLVER,
    });
    assert.equal(prepared.text, "[图片]");
    assert.equal(prepared.images.length, 1);
    assert.equal(prepared.images[0].type, "image");
    assert.equal(prepared.images[0].mimeType, "image/png");
    assert.equal(prepared.images[0].data, PNG_BYTES.toString("base64"));
    assert.ok(prepared.tempPath);
    cleanupTemp(prepared.tempPath);
    let removed = false;
    for (let i = 0; i < 50 && !removed; i++) {
      await sleep(20);
      try {
        await stat(prepared.tempPath);
      } catch {
        removed = true;
      }
    }
    assert.equal(removed, true, "temp file should be removed by cleanupTemp");
  } finally {
    await temp.cleanup();
  }
});

test("non-image media degrade to a local path note", async () => {
  const temp = await makeTempDir("media-");
  try {
    const prepared = await prepareInboundMedia({
      mediaUrl: "https://media.example.com/report.pdf",
      payloadType: 5,
      mediaName: "report.pdf",
      downloadDir: temp.dir,
      policy: {},
      fetchImpl: fakeFetch(Buffer.from("pdf-bytes")),
      resolve: PUBLIC_RESOLVER,
    });
    assert.match(prepared.text, /\[文件\] report\.pdf/);
    assert.match(prepared.text, /本地路径/);
    assert.equal(prepared.images, undefined);
    cleanupTemp(prepared.tempPath);
  } finally {
    await temp.cleanup();
  }
});

test("oversized downloads are rejected with a placeholder", async () => {
  const temp = await makeTempDir("media-");
  try {
    const prepared = await prepareInboundMedia({
      mediaUrl: "https://media.example.com/big.png",
      payloadType: 3,
      downloadDir: temp.dir,
      policy: {},
      maxBytes: 4,
      fetchImpl: fakeFetch(Buffer.concat([PNG_BYTES, PNG_BYTES])),
      resolve: PUBLIC_RESOLVER,
    });
    assert.match(prepared.text, /下载失败/);
    assert.equal(prepared.images, undefined);
  } finally {
    await temp.cleanup();
  }
});

test("loopback media URLs are blocked before any fetch happens", async () => {
  const temp = await makeTempDir("media-");
  const fetchImpl = fakeFetch();
  try {
    const downloaded = await downloadToTemp(
      "http://127.0.0.1:8080/secret.png",
      temp.dir,
      undefined,
      {},
      { fetchImpl, resolve: PUBLIC_RESOLVER }
    );
    assert.equal(downloaded, null);
    assert.equal(fetchImpl.calls.length, 0, "blocked URL must not be fetched");
  } finally {
    await temp.cleanup();
  }
});

test("outbound markers are parsed; unknown kinds are preserved", () => {
  const { text, media } = extractOutboundMedia(
    "看这个 [image:/tmp/a.png] 和 [file:/tmp/b.pdf] 还有 [video:/tmp/c.mp4]"
  );
  assert.equal(media.length, 2);
  assert.deepEqual(media[0], { path: "/tmp/a.png", isImage: true });
  assert.deepEqual(media[1], { path: "/tmp/b.pdf", isImage: false });
  assert.match(text, /\[video:\/tmp\/c\.mp4\]/);
  assert.doesNotMatch(text, /\[image:/);
});

test("outbound path fence accepts inside, rejects outside", async () => {
  const allowed = await makeTempDir("media-inside-");
  const outside = await makeTempDir("media-outside-");
  try {
    const { writeFile } = await import("node:fs/promises");
    const insideFile = path.join(allowed.dir, "ok.txt");
    await writeFile(insideFile, "ok");
    const outsideFile = path.join(outside.dir, "secret.txt");
    await writeFile(outsideFile, "secret");
    assert.equal(await resolveAllowedLocalPath(insideFile, [allowed.dir]), insideFile);
    assert.equal(await resolveAllowedLocalPath(outsideFile, [allowed.dir]), null);
  } finally {
    await allowed.cleanup();
    await outside.cleanup();
  }
});
