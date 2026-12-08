/**
 * 公开 API（供测试/二次开发使用）。
 */

export { createApp, type CreateAppOptions, type PiWildfireApp } from "./app.js";
export { AccessControl, type AuthDecision } from "./access.js";
export { MessageBridge, type MessageBridgeOptions } from "./bridge.js";
export {
  ConfigError,
  describeConfig,
  expandHome,
  loadConfigFromEnv,
  resolveWorkspace,
  type WildfireConfig,
} from "./config.js";
export { FatalGatewayError, Gateway, type GatewayOptions } from "./gateway.js";
export { createLogger, createNullLogger, formatLogLine, type Logger, type LogLevel } from "./logger.js";
export {
  cleanupTemp,
  downloadToTemp,
  extractOutboundMedia,
  prepareInboundMedia,
  type InboundMediaRequest,
  type OutboundMedia,
  type PreparedInboundMedia,
} from "./media.js";
export {
  classifyBlockedAddress,
  fetchMediaWithPolicy,
  hostAllowed,
  MediaUrlError,
  normalizePolicy,
  validateMediaUrl,
  type MediaUrlPolicy,
} from "./mediaPolicy.js";
export {
  conversationKey,
  decodeQuoteFromPayload,
  dedupKey,
  extractMentionedUids,
  extractPayloadInfo,
  isMentionedForRobot,
  parseInbound,
  replyConversation,
  shouldRespondToGroup,
  stripLeadingMention,
  type ParsedInbound,
} from "./protocol.js";
export {
  describeTurnFailure,
  extractAssistantText,
  ReplyStream,
  type ReplyStreamOptions,
  type StreamSender,
} from "./reply.js";
export {
  PiSessionManager,
  type PiSessionFactory,
  type PiSessionLike,
  type SessionEntry,
} from "./sessions.js";
export { StateStore, type SessionRecord } from "./state.js";
export { parseCommand, looksLikeCommand } from "./commands.js";
