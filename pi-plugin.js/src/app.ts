/**
 * 应用装配：把配置、状态、网关、Pi 会话管理器、访问控制、消息桥接起来。
 *
 * 与 main.ts 分离是为了可测试：测试可以注入假的 Pi 会话工厂，并指向
 * 一个本地假网关，从而离线验证完整链路（鉴权、入站、流式回复、命令）。
 */

import { AccessControl } from "./access.js";
import { MessageBridge } from "./bridge.js";
import { describeConfig, type WildfireConfig } from "./config.js";
import { Gateway } from "./gateway.js";
import type { Logger } from "./logger.js";
import type { PiSessionFactory } from "./sessions.js";
import { PiSessionManager } from "./sessions.js";
import { StateStore } from "./state.js";

export interface CreateAppOptions {
  config: WildfireConfig;
  logger: Logger;
  /** Pi 会话工厂（生产环境来自 piAgent.ts，测试可注入假实现）。 */
  factory: PiSessionFactory;
  /** 共享 ModelRuntime（可选，/model 命令用）。 */
  modelRuntime?: any;
}

export interface PiWildfireApp {
  config: WildfireConfig;
  logger: Logger;
  store: StateStore;
  gateway: Gateway;
  sessions: PiSessionManager;
  access: AccessControl;
  bridge: MessageBridge;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export function createApp(options: CreateAppOptions): PiWildfireApp {
  const { config, logger } = options;
  const store = new StateStore(config.stateDir, logger, config.statusFile);
  const gateway = new Gateway({ config, logger, store });
  const sessions = new PiSessionManager({
    config,
    logger,
    store,
    factory: options.factory,
  });
  const access = new AccessControl(config, logger);
  const bridge = new MessageBridge({
    config,
    logger,
    gateway,
    sessions,
    access,
    modelRuntime: options.modelRuntime,
  });
  gateway.setMessageHandler((data: any) => bridge.handleInbound(data));
  bridge.setModelRuntime(options.modelRuntime);

  let started = false;
  let stopped = false;

  return {
    config,
    logger,
    store,
    gateway,
    sessions,
    access,
    bridge,
    async start(): Promise<void> {
      if (started) return;
      started = true;
      await store.init();
      sessions.start();
      await gateway.start();
      access.setOwner(gateway.getOwner());
      access.setRobotName(gateway.getRobotName());
      logger.info(`[wildfire] pi bridge started: ${JSON.stringify(describeConfig(config))}`);
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await gateway.stop().catch((err: any) => {
        logger.warn(`[wildfire] gateway stop failed: ${String(err?.message ?? err)}`);
      });
      await sessions.disposeAll();
      await store.flush();
      logger.info("[wildfire] pi bridge stopped");
    },
  };
}
