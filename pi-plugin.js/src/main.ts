#!/usr/bin/env node
/**
 * 野火 IM × Pi 桥接进程入口。
 *
 * 配置全部来自 WILDFIRE_* 环境变量（见 README / PI_INTEGRATION.md）。
 * 进程退出码：
 *   0 = 正常停止（SIGINT/SIGTERM）
 *   1 = 启动失败（网关鉴权失败、Pi 运行时不可用、模型配置非法等）
 *   2 = 配置错误
 */

import { createApp, type PiWildfireApp } from "./app.js";
import { ConfigError, describeConfig, loadConfigFromEnv } from "./config.js";
import { FatalGatewayError } from "./gateway.js";
import { createLogger } from "./logger.js";
import { createModelRuntime, makePiSessionFactory } from "./piAgent.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfigFromEnv();
  } catch (err) {
    if (err instanceof ConfigError) {
      console.error(err.message);
      process.exitCode = 2;
      return;
    }
    throw err;
  }

  const logger = createLogger({ level: config.logLevel, file: config.logFile });
  logger.info(`[wildfire] starting pi bridge: ${JSON.stringify(describeConfig(config))}`);

  let app: PiWildfireApp | undefined;
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[wildfire] received ${signal}, shutting down...`);
    try {
      await app?.stop();
      process.exit(0);
    } catch (err: any) {
      logger.error(`[wildfire] shutdown failed: ${String(err?.message ?? err)}`);
      process.exit(1);
    }
  };

  try {
    let modelRuntime;
    try {
      modelRuntime = await createModelRuntime(config);
    } catch (err: any) {
      logger.error(
        `[wildfire] 无法初始化 Pi 运行时（agentDir=${config.agentDir}）：${String(err?.message ?? err)}`
      );
      logger.error(
        "[wildfire] 请先安装并登录 Pi：`pi /login`（或配置 ~/.pi/agent/auth.json / 模型环境变量）"
      );
      throw err;
    }

    // 模型配置在启动时校验（WILDFIRE_MODEL 非法直接失败，而不是等第一条消息才报错）。
    const factory = makePiSessionFactory({ config, logger, modelRuntime });
    app = createApp({ config, logger, factory, modelRuntime });

    process.on("SIGINT", () => void shutdown("SIGINT"));
    process.on("SIGTERM", () => void shutdown("SIGTERM"));
    process.on("unhandledRejection", (reason: unknown) => {
      logger.error(`[wildfire] unhandled rejection: ${String((reason as any)?.stack ?? reason)}`);
    });
    process.on("uncaughtException", (err: Error) => {
      logger.error(`[wildfire] uncaught exception: ${String(err?.stack ?? err)}`);
      void shutdown("uncaughtException");
    });

    await app.start();
  } catch (err: any) {
    if (err instanceof FatalGatewayError) {
      logger.error(`[wildfire] ${err.message}`);
    } else {
      logger.error(`[wildfire] startup failed: ${String(err?.message ?? err)}`);
      if (process.env.WILDFIRE_LOG_LEVEL === "debug") {
        logger.error(String(err?.stack ?? err));
      }
    }
    await app?.stop().catch(() => {});
    process.exit(1);
  }

  logger.info("[wildfire] ready: 在野火 IM 里私聊机器人或在群里 @ 机器人开始对话");
}

void main();
