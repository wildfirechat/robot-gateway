/**
 * 媒体处理：
 * - 入站：按 SSRF 策略下载 IM 媒体到本地；图片以 base64 image block 交给 Pi
 *   （模型支持视觉时），其它类型把本地路径写进提示词，agent 可用文件工具读取。
 * - 出站：解析 agent 回复里的 `[image:path]` / `[file:path]` 标记，路径必须位于
 *   允许目录（工作区 / allowedRoots）内才允许上传，防提示注入外泄本地文件。
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "./logger.js";
import {
  fetchMediaWithPolicy,
  MediaUrlError,
  type MediaResolver,
  type MediaUrlPolicy,
} from "./mediaPolicy.js";

export interface PreparedInboundMedia {
  /** 追加到提示词里的文本（占位/本地路径/文件名）。 */
  text: string;
  /** 图片内容块（base64，不含 data: 前缀）。 */
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** 回合结束后可清理的临时文件。 */
  tempPath?: string;
}

export interface InboundMediaRequest {
  mediaUrl?: string;
  payloadType: number;
  mediaName?: string;
  downloadDir: string;
  policy: MediaUrlPolicy;
  /** 下载大小上限；默认 20MB。 */
  maxBytes?: number;
  /** 下载超时；默认 30s。 */
  timeoutMs?: number;
  /** 测试注入：替换 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试注入：替换 DNS 解析。 */
  resolve?: MediaResolver;
  logger?: Logger;
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export function mimeFromExt(name: string, fallback: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    bmp: "image/bmp",
    heic: "image/heic",
    amr: "audio/amr",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    opus: "audio/opus",
    aac: "audio/aac",
    wav: "audio/wav",
    flac: "audio/flac",
    mp4: "video/mp4",
    mov: "video/quicktime",
    avi: "video/x-msvideo",
    mkv: "video/x-matroska",
    webm: "video/webm",
  };
  return map[ext] ?? fallback;
}

export function isImageExt(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|bmp|heic)$/i.test(name);
}

/** 下载媒体到 `downloadDir`；失败返回 null（调用方降级为纯文本）。 */
export async function downloadToTemp(
  remoteUrl: string,
  downloadDir: string,
  logger?: Logger,
  policy?: MediaUrlPolicy,
  options: {
    maxBytes?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    resolve?: MediaResolver;
  } = {}
): Promise<{ path: string; ext: string; bytes: number } | null> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  try {
    await mkdir(downloadDir, { recursive: true });
    const urlPath = remoteUrl.split("?")[0];
    const rawExt = (urlPath.split(".").pop()?.toLowerCase() ?? "bin").replace(/[^a-z0-9]/g, "");
    const safeExt = /^[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : "bin";
    const localPath = path.join(downloadDir, `wildfire-${randomUUID()}.${safeExt}`);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("media download timeout")),
      timeoutMs
    );
    try {
      const response = await fetchMediaWithPolicy(remoteUrl, policy, {
        signal: controller.signal,
        fetchImpl: options.fetchImpl,
        resolve: options.resolve,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      if (!response.body) throw new Error("no response body");
      const chunks: Buffer[] = [];
      let total = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new Error(`media too large (over ${maxBytes} bytes)`);
        chunks.push(Buffer.from(value));
      }
      const buffer = Buffer.concat(chunks);
      await writeFile(localPath, buffer);
      return { path: localPath, ext: safeExt, bytes: buffer.byteLength };
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    if (err instanceof MediaUrlError) {
      logger?.warn(
        `[wildfire-media] download blocked (${err.code}) host=${err.host ?? "-"}: ${err.message}`
      );
    } else {
      logger?.warn(`[wildfire-media] download failed for ${remoteUrl}: ${String(err?.message ?? err)}`);
    }
    return null;
  }
}

/**
 * 准备入站媒体。没有 mediaUrl 或下载失败时返回 null，由调用方使用占位文本。
 */
export async function prepareInboundMedia(
  request: InboundMediaRequest
): Promise<PreparedInboundMedia | null> {
  const { mediaUrl, payloadType, mediaName, downloadDir, policy, logger } = request;
  if (!mediaUrl) return null;

  const downloaded = await downloadToTemp(mediaUrl, downloadDir, logger, policy, {
    maxBytes: request.maxBytes,
    timeoutMs: request.timeoutMs,
    fetchImpl: request.fetchImpl,
    resolve: request.resolve,
  });
  if (!downloaded) {
    return {
      text:
        payloadType === 3
          ? "[图片]（下载失败）"
          : `[${payloadType === 2 ? "语音" : payloadType === 4 ? "视频" : "附件"}]（下载失败）`,
    };
  }

  try {
    if (payloadType === 3 && isImageExt(downloaded.path)) {
      const data = await readFile(downloaded.path);
      return {
        text: "[图片]",
        images: [
          {
            type: "image",
            data: data.toString("base64"),
            mimeType: mimeFromExt(downloaded.path, "image/jpeg"),
          },
        ],
        tempPath: downloaded.path,
      };
    }
    const label =
      payloadType === 2 ? "[语音]" : payloadType === 4 ? "[视频]" : payloadType === 5 ? "[文件]" : "[附件]";
    const name = mediaName ? ` ${mediaName}` : "";
    return {
      text: `${label}${name} 本地路径: ${downloaded.path}`,
      tempPath: downloaded.path,
    };
  } catch (err: any) {
    logger?.warn(`[wildfire-media] prepare failed: ${String(err?.message ?? err)}`);
    return { text: "[附件]（读取失败）", tempPath: downloaded.path };
  }
}

export interface OutboundMedia {
  path: string;
  isImage: boolean;
}

/** 解析 agent 回复里的 `[image:path]` / `[media:path]` / `[file:path]` 标记。 */
export function extractOutboundMedia(text: string): { text: string; media: OutboundMedia[] } {
  const media: OutboundMedia[] = [];
  const cleaned = text.replace(
    /\[(image|media|file):([^\]]+)\]/g,
    (_all, kind: string, rawPath: string) => {
      const trimmed = rawPath.trim();
      if (trimmed) {
        media.push({ path: trimmed, isImage: kind === "image" || isImageExt(trimmed) });
      }
      return "";
    }
  );
  return { text: cleaned, media };
}

/**
 * 出站媒体安全围栏：realpath 后必须位于允许目录内。
 * 防止提示注入让 agent 把 `/etc/passwd` 之类的文件发到 IM。
 */
export async function resolveAllowedLocalPath(
  candidate: string,
  allowedDirs: string[],
  logger?: Logger
): Promise<string | null> {
  try {
    const canonical = await realpath(candidate);
    const info = await stat(canonical);
    if (!info.isFile()) return null;
    for (const dir of allowedDirs) {
      const root = await realpath(dir).catch(() => null);
      if (root === null) continue;
      if (canonical === root || canonical.startsWith(root + path.sep)) return canonical;
    }
    logger?.warn(`[wildfire-media] outbound path rejected (outside allowed dirs): ${candidate}`);
    return null;
  } catch (err: any) {
    logger?.warn(
      `[wildfire-media] outbound path rejected: ${candidate} (${String(err?.message ?? err)})`
    );
    return null;
  }
}

/** 删除临时文件（best effort）。 */
export function cleanupTemp(tempPath?: string): void {
  if (!tempPath) return;
  unlink(tempPath).catch(() => {});
}
