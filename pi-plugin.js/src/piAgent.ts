/**
 * 生产环境的 Pi 会话工厂（@earendil-works/pi-coding-agent SDK）。
 *
 * 与 CLI 共享同一套 Pi 配置：`WILDFIRE_AGENT_DIR`（默认 ~/.pi/agent）里的
 * auth.json / models.json / settings.json、扩展、skills、AGENTS.md 都会被加载；
 * 每个 IM 会话拥有独立的 SessionManager（会话文件落在本插件 stateDir 下），
 * 但共享一个 ModelRuntime（凭据/模型目录只加载一次）。
 */

import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  createAgentSession,
  ModelRuntime,
  resolveCliModel,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { WildfireConfig } from "./config.js";
import type { Logger } from "./logger.js";
import type { PiSessionFactory, PiSessionLike } from "./sessions.js";

/** 创建共享的 ModelRuntime（凭据 + 模型目录）。 */
export async function createModelRuntime(config: WildfireConfig): Promise<ModelRuntime> {
  return ModelRuntime.create({
    authPath: path.join(config.agentDir, "auth.json"),
    modelsPath: path.join(config.agentDir, "models.json"),
  });
}

export function makePiSessionFactory(options: {
  config: WildfireConfig;
  logger: Logger;
  modelRuntime: ModelRuntime;
}): PiSessionFactory {
  const { config, logger, modelRuntime } = options;

  // 启动时一次性解析 WILDFIRE_MODEL：配置错误立即失败（main 退出码 1），
  // 而不是等第一条 IM 消息进来才报"无法创建 Pi 会话"。
  let model: any;
  let configuredThinkingLevel: any;
  if (config.model) {
    const resolved = resolveCliModel({ cliModel: config.model, modelRuntime });
    if (resolved.error || !resolved.model) {
      throw new Error(`WILDFIRE_MODEL "${config.model}" 无法解析：${resolved.error ?? "未找到匹配模型"}`);
    }
    model = resolved.model;
    configuredThinkingLevel = resolved.thinkingLevel;
    logger.info(
      `[wildfire] pi model: ${resolved.model.provider}/${resolved.model.id}${
        configuredThinkingLevel ? ` (thinking=${configuredThinkingLevel})` : ""
      }`
    );
  }
  if (config.thinkingLevel) configuredThinkingLevel = config.thinkingLevel;

  return async (args) => {
    await mkdir(args.workspace, { recursive: true });
    const sessionDir = path.join(config.stateDir, "sessions");
    await mkdir(sessionDir, { recursive: true });

    // 优先用会话文件恢复（最精确）；退化为按 session id 查找；都失败则新建。
    let existingFile: string | undefined;
    if (args.sessionFile && existsSync(args.sessionFile)) {
      existingFile = args.sessionFile;
    } else if (args.sessionId) {
      existingFile = SessionManager.findById(args.workspace, args.sessionId, sessionDir);
    }
    const sessionManager = existingFile
      ? SessionManager.open(existingFile, sessionDir, args.workspace)
      : SessionManager.create(args.workspace, sessionDir);

    const { session, modelFallbackMessage } = await createAgentSession({
      cwd: args.workspace,
      agentDir: config.agentDir,
      modelRuntime,
      model,
      thinkingLevel: configuredThinkingLevel,
      sessionManager,
      tools: config.tools && config.tools.length > 0 ? config.tools : undefined,
      noTools: config.noTools,
      excludeTools:
        config.excludeTools && config.excludeTools.length > 0 ? config.excludeTools : undefined,
    });
    if (modelFallbackMessage) {
      logger.warn(`[wildfire] pi model fallback: ${modelFallbackMessage}`);
    }
    logger.debug(
      `[wildfire] pi session created: key=${args.key} model=${
        session.model ? `${session.model.provider}/${session.model.id}` : "(none)"
      } workspace=${args.workspace}`
    );
    return session as unknown as PiSessionLike;
  };
}
