/**
 * 野火 IM 侧斜杠命令。
 *
 * 命令直接由插件处理，不进入模型（避免把 `/help` 当成 prompt 烧 token）：
 *  - /help    查看帮助（所有被放行的用户）
 *  - /status  查看当前会话状态（所有被放行的用户）
 *  - /stop    中断当前回合（所有被放行的用户，停止是安全操作）
 *  - /new     清空上下文开新会话（仅 owner/管理员）
 *  - /model   查看/切换模型（切换仅 owner/管理员）
 */

import type { AccessControl } from "./access.js";
import type { WildfireConfig } from "./config.js";
import type { Logger } from "./logger.js";
import {
  replyConversation,
  stripLeadingMention,
  type ParsedInbound,
} from "./protocol.js";
import type { PiSessionManager } from "./sessions.js";
import type { Gateway } from "./gateway.js";

export interface CommandContext {
  config: WildfireConfig;
  logger: Logger;
  access: AccessControl;
  sessions: PiSessionManager;
  gateway: Gateway;
  /** 取消当前回合（bridge 实现：递增 epoch + abort 会话 + 取消流）。 */
  abortTurn(key: string, reason?: string): Promise<void>;
  /** 当前会话排队的消息数。 */
  queueLength(key: string): number;
  /** 共享 ModelRuntime（可选，仅 /model list 用）。 */
  modelRuntime?: any;
}

export const COMMANDS = ["/help", "/status", "/stop", "/new", "/model"] as const;

function replyTarget(msg: ParsedInbound) {
  return replyConversation(msg.conversation, msg.sender);
}

function isCommandText(text: string): boolean {
  return /^\/[a-z][a-z0-9_-]*/i.test(text.trim());
}

/** 解析命令名与参数（忽略开头的 @机器人）。 */
export function parseCommand(rawText: string): { name: string; args: string[] } | null {
  const text = rawText.trim();
  const match = /^\/([a-zA-Z][a-zA-Z0-9_-]*)(\s+([\s\S]*))?$/.exec(text);
  if (!match) return null;
  return {
    name: match[1].toLowerCase(),
    args: match[3] ? match[3].trim().split(/\s+/).filter(Boolean) : [],
  };
}

/** 是否是斜杠命令（在群聊里也不受 @ 触发策略限制）。 */
export function looksLikeCommand(text: string): boolean {
  return isCommandText(text);
}

export async function handleCommand(msg: ParsedInbound, ctx: CommandContext): Promise<boolean> {
  let text = msg.text;
  if (msg.isGroup) text = stripLeadingMention(text, ctx.access.getRobotName());
  const command = parseCommand(text);
  if (!command) return false;

  const target = replyTarget(msg);
  const key = msg.key;
  const admin = ctx.access.isAdmin(msg.sender);
  const send = (body: string) => ctx.gateway.sendText(target, body);

  switch (command.name) {
    case "help": {
      await send(helpText(ctx.config, admin));
      return true;
    }
    case "status": {
      await send(statusText(ctx, key, msg));
      return true;
    }
    case "stop": {
      await ctx.abortTurn(key, "用户发送 /stop");
      await send("⏹ 已停止当前回合。");
      return true;
    }
    case "new": {
      if (!admin) {
        await send("只有机器人 owner/管理员可以执行 /new。");
        return true;
      }
      await ctx.abortTurn(key, "用户发送 /new");
      await ctx.sessions.reset(key);
      await send("🆕 已开启新会话（上下文已清空）。");
      return true;
    }
    case "model": {
      await handleModel(command.args, msg, ctx, admin, send);
      return true;
    }
    default: {
      await send(`未知命令 /${command.name}。发送 /help 查看可用命令。`);
      return true;
    }
  }
}

async function handleModel(
  args: string[],
  msg: ParsedInbound,
  ctx: CommandContext,
  admin: boolean,
  send: (text: string) => Promise<boolean>
): Promise<void> {
  const entry = ctx.sessions.get(msg.key) ?? (await ctx.sessions.acquire(msg.key));
  const modelRuntime = (entry.session as any).modelRuntime ?? ctx.modelRuntime;
  const currentModel = entry.session.model;

  if (args.length === 0 || args[0] === "current") {
    const context = entry.session.getContextUsage?.();
    const contextText =
      context && (context.tokens || context.contextWindow)
        ? `，上下文 ${context.tokens ?? "?"}/${context.contextWindow ?? "?"}`
        : "";
    await send(
      `当前模型：${
        currentModel ? `${currentModel.provider}/${currentModel.id}` : "(未配置)"
      }${contextText}\n发送 /model list 查看可用模型；/model <provider/model> 切换（管理员）。`
    );
    return;
  }

  if (args[0] === "list") {
    if (!modelRuntime) {
      await send("模型列表不可用：Pi 运行时未初始化。");
      return;
    }
    try {
      const available: any[] = await modelRuntime.getAvailable();
      const items = (available ?? []).slice(0, 25).map((model) => `${model.provider}/${model.id}`);
      await send(
        items.length > 0
          ? `可用模型（最多显示 25 个）：\n${items.join("\n")}`
          : "当前没有已配置凭据的可用模型。"
      );
    } catch (err: any) {
      await send(`读取模型列表失败：${String(err?.message ?? err)}`);
    }
    return;
  }

  if (!admin) {
    await send("只有机器人 owner/管理员可以切换模型。");
    return;
  }
  const pattern = args.join(" ");
  if (!modelRuntime) {
    await send("模型切换不可用：Pi 运行时未初始化。");
    return;
  }
  try {
    const { resolveCliModel } = await import("@earendil-works/pi-coding-agent");
    const resolved: any = resolveCliModel({ cliModel: pattern, modelRuntime });
    if (resolved.error || !resolved.model) {
      await send(`模型 "${pattern}" 解析失败：${resolved.error ?? "未找到"}`);
      return;
    }
    if (typeof entry.session.setModel === "function") {
      await entry.session.setModel(resolved.model);
    }
    await send(
      `✅ 已切换模型为 ${resolved.model.provider}/${resolved.model.id}${
        resolved.thinkingLevel ? `（推理等级 ${resolved.thinkingLevel}）` : ""
      }，下一条消息生效。`
    );
  } catch (err: any) {
    await send(`模型切换失败：${String(err?.message ?? err)}`);
  }
}

function helpText(config: WildfireConfig, admin: boolean): string {
  const lines = [
    "🤖 野火 IM × Pi 机器人",
    "",
    "直接发消息即可与 Pi 对话；群聊里需要 @ 机器人" +
      (config.groupKeywordTriggers ? "（或以问号/帮助关键词结尾）" : "") +
      "。",
    "",
    "可用命令：",
    "  /help          查看本帮助",
    "  /status        查看当前会话状态",
    "  /stop          中断当前回合",
  ];
  if (admin) {
    lines.push(
      "  /new           清空上下文，开启新会话",
      "  /model         查看当前模型 / list 列出可用模型 / <名称> 切换模型"
    );
  } else {
    lines.push("  /new /model    仅机器人 owner/管理员可用");
  }
  lines.push("", "让 Pi 只发文件：在回复里写 [file:/绝对路径] 或 [image:/绝对路径]（需位于工作区内）。");
  return lines.join("\n");
}

function statusText(ctx: CommandContext, key: string, msg: ParsedInbound): string {
  const entry = ctx.sessions.get(key);
  const lines: string[] = ["📊 会话状态"];
  lines.push(`会话键：${key}`);
  lines.push(`会话类型：${msg.isGroup ? "群聊" : "私聊"}`);
  lines.push(`排队消息：${ctx.queueLength(key)}`);
  if (!entry) {
    lines.push("Pi 会话：尚未创建（发送任意消息后创建）");
  } else {
    const usage = entry.session.getContextUsage?.();
    const model = entry.session.model
      ? `${entry.session.model.provider}/${entry.session.model.id}`
      : "(未配置)";
    lines.push(`工作目录：${entry.workspace}`);
    lines.push(`模型：${model}`);
    lines.push(`Pi 会话 ID：${entry.session.sessionManager?.getSessionId?.() ?? "-"}`);
    lines.push(`已完成回合：${entry.turnCount}`);
    lines.push(`当前状态：${entry.activeStream ? "运行中" : "空闲"}`);
    if (usage && (usage.tokens || usage.contextWindow)) {
      lines.push(`上下文占用：${usage.tokens ?? "?"}/${usage.contextWindow ?? "?"}`);
    }
  }
  const access = ctx.access.status();
  lines.push(`机器人 owner：${String(access.owner ?? "-")}`);
  return lines.join("\n");
}
