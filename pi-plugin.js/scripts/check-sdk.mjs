#!/usr/bin/env node
/**
 * 构建期校验：确认运行期依赖的公开接口在本机解析到的版本里都存在。
 *
 * 背景：本插件同时依赖三个包的公开 API：
 *  - @wildfirechat/robot-gateway-client-sdk（file:../client.js，随仓库演进）
 *  - @wildfirechat/server-sdk（npm，流式文本消息类）
 *  - @earendil-works/pi-coding-agent（Pi SDK：会话/模型运行时）
 * 任何一个包升级后移除/改名接口，运行时才会暴露问题；此脚本在 build/pack 前拦截。
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const problems = [];

async function load(specifier) {
  try {
    return await import(specifier);
  } catch (err) {
    problems.push(`无法加载 ${specifier}: ${err.message}`);
    return null;
  }
}

function assertExport(moduleName, mod, name, predicate) {
  const value = mod?.[name];
  if (value === undefined) {
    problems.push(`${moduleName}: 缺少导出 ${name}`);
    return undefined;
  }
  if (predicate && !predicate(value)) {
    problems.push(`${moduleName}: 导出 ${name} 形态不符合预期`);
  }
  return value;
}

const client = await load("@wildfirechat/robot-gateway-client-sdk");
const RobotServiceClient = assertExport(
  "@wildfirechat/robot-gateway-client-sdk",
  client,
  "RobotServiceClient",
  (value) => typeof value === "function"
);
if (RobotServiceClient) {
  for (const method of [
    "connect",
    "close",
    "isAuthenticated",
    "sendMessage",
    "getProfile",
    "getUserInfo",
    "getMessage",
    "uploadFile",
  ]) {
    if (typeof RobotServiceClient.prototype[method] !== "function") {
      problems.push(`RobotServiceClient: 缺少方法 ${method}()`);
    }
  }
}

const serverSdk = await load("@wildfirechat/server-sdk");
assertExport(
  "@wildfirechat/server-sdk",
  serverSdk,
  "StreamingTextGeneratingMessageContent",
  (value) => typeof value === "function"
);
assertExport(
  "@wildfirechat/server-sdk",
  serverSdk,
  "StreamingTextGeneratedMessageContent",
  (value) => typeof value === "function"
);
assertExport("@wildfirechat/server-sdk", serverSdk, "ImageMessageContent", (value) => typeof value === "function");
assertExport("@wildfirechat/server-sdk", serverSdk, "FileMessageContent", (value) => typeof value === "function");
assertExport(
  "@wildfirechat/server-sdk",
  serverSdk,
  "MessageContentMediaType",
  (value) => !!value && (typeof value === "object" || typeof value === "function")
);

const piSdk = await load("@earendil-works/pi-coding-agent");
assertExport("@earendil-works/pi-coding-agent", piSdk, "createAgentSession", (value) => typeof value === "function");
assertExport("@earendil-works/pi-coding-agent", piSdk, "ModelRuntime", (value) => typeof value === "function");
assertExport("@earendil-works/pi-coding-agent", piSdk, "SessionManager", (value) => typeof value === "function");
assertExport("@earendil-works/pi-coding-agent", piSdk, "resolveCliModel", (value) => typeof value === "function");

let piVersion = "unknown";
try {
  const packageJsonPath = path.join(
    here,
    "..",
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "package.json"
  );
  piVersion = JSON.parse(readFileSync(packageJsonPath, "utf8")).version ?? "unknown";
} catch {
  // version is informational only
}

if (problems.length > 0) {
  console.error("[check-sdk] FAILED:");
  for (const problem of problems) console.error("  - " + problem);
  process.exitCode = 1;
} else {
  console.log(`[check-sdk] OK: robot-gateway client SDK / server-sdk / pi-coding-agent@${piVersion}`);
}
