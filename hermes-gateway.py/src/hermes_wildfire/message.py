"""Wildfire IM message payload builders and Hermes event converters."""

from __future__ import annotations

import base64
import json
import logging
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any

logger = logging.getLogger(__name__)

# Wildfire IM message content types (match Java/JS SDK)
CONTENT_TYPE_TEXT = 1
CONTENT_TYPE_VOICE = 2
CONTENT_TYPE_IMAGE = 3
CONTENT_TYPE_LOCATION = 4
CONTENT_TYPE_FILE = 5
CONTENT_TYPE_VIDEO = 6

# Wildfire IM streaming text content types
CONTENT_TYPE_STREAMING_GENERATING = 14
CONTENT_TYPE_STREAMING_GENERATED = 15

# Wildfire IM typing indicator content type
CONTENT_TYPE_TYPING = 91

# Wildfire IM typing content sub-types
TYPING_TEXT = 0
TYPING_VOICE = 1
TYPING_CAMERA = 2
TYPING_LOCATION = 3
TYPING_FILE = 4

# Wildfire IM conversation types
CONVERSATION_TYPE_SINGLE = 0
CONVERSATION_TYPE_GROUP = 1
CONVERSATION_TYPE_CHANNEL = 2

# Gateway control commands that answer an exec-approval prompt. They are the
# only commands admitted without an @mention (see should_respond_to_group).
APPROVAL_COMMANDS = frozenset({"approve", "deny"})

# Media types for MessagePayload.mediaType
MEDIA_TYPE_IMAGE = 1
MEDIA_TYPE_VOICE = 2
MEDIA_TYPE_VIDEO = 3
MEDIA_TYPE_FILE = 4


@dataclass(frozen=True)
class WildfireTarget:
    """Parsed Wildfire IM target identifier."""

    id: str
    is_group: bool

    @property
    def conversation_type(self) -> int:
        return CONVERSATION_TYPE_GROUP if self.is_group else CONVERSATION_TYPE_SINGLE


def parse_target(value: str) -> WildfireTarget | None:
    """Parse a target string like ``user:userId`` or ``group:groupId``."""
    value = value.strip()
    if not value:
        return None
    lower = value.lower()
    if lower.startswith("group:"):
        return WildfireTarget(id=value[6:].strip(), is_group=True)
    if lower.startswith("user:"):
        return WildfireTarget(id=value[5:].strip(), is_group=False)
    # Bare ID: assume user by default (Hermes chat_id semantics)
    return WildfireTarget(id=value, is_group=False)


def build_conversation(target: WildfireTarget) -> dict[str, Any]:
    return {
        "type": target.conversation_type,
        "target": target.id,
        "line": 0,
    }


def build_text_payload(text: str) -> dict[str, Any]:
    return {
        "type": CONTENT_TYPE_TEXT,
        "searchableContent": text,
        "content": "",
        "persistFlag": 3,
    }


def build_streaming_generating_payload(text: str, stream_id: str) -> dict[str, Any]:
    """Build a Wildfire streaming-text-generating payload.

    Multiple generating payloads with the same ``stream_id`` update the same
    message bubble on the client. The final payload should use
    :func:`build_streaming_generated_payload` with the same ``stream_id``.
    """
    return {
        "type": CONTENT_TYPE_STREAMING_GENERATING,
        "searchableContent": text,
        "content": stream_id,
        "persistFlag": 3,
    }


def build_streaming_generated_payload(text: str, stream_id: str) -> dict[str, Any]:
    """Build a Wildfire streaming-text-generated (completed) payload."""
    return {
        "type": CONTENT_TYPE_STREAMING_GENERATED,
        "searchableContent": text,
        "content": stream_id,
        "persistFlag": 3,
    }


def build_typing_payload(typing_type: int = TYPING_TEXT) -> dict[str, Any]:
    """Build a Wildfire typing-indicator payload.

    Matches ``cn.wildfirechat.sdk.messagecontent.TypingMessageContent``:
    content type 91, persist flag 4, content field is the typing sub-type.
    """
    return {
        "type": CONTENT_TYPE_TYPING,
        "content": str(typing_type),
        "persistFlag": 4,
    }


def build_image_payload(remote_url: str) -> dict[str, Any]:
    return {
        "type": CONTENT_TYPE_IMAGE,
        "searchableContent": "[图片]",
        "content": "",
        "remoteMediaUrl": remote_url,
        "mediaType": MEDIA_TYPE_IMAGE,
        "persistFlag": 3,
    }


def build_video_payload(remote_url: str, duration: int = 0) -> dict[str, Any]:
    return {
        "type": CONTENT_TYPE_VIDEO,
        "searchableContent": "[视频]",
        "content": json.dumps({"d": duration, "duration": duration}),
        "remoteMediaUrl": remote_url,
        "mediaType": MEDIA_TYPE_VIDEO,
        "persistFlag": 3,
    }


def build_file_payload(remote_url: str, name: str, size: int = 0) -> dict[str, Any]:
    return {
        "type": CONTENT_TYPE_FILE,
        "searchableContent": name,
        "content": str(size),
        "remoteMediaUrl": remote_url,
        "mediaType": MEDIA_TYPE_FILE,
        "persistFlag": 3,
    }


def _pick_media_url(payload: dict[str, Any]) -> str | None:
    candidates = [
        payload.get("remoteMediaUrl"),
        payload.get("mediaUrl"),
        payload.get("remoteUrl"),
        payload.get("url"),
    ]
    for value in candidates:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def extract_message_text(payload: dict[str, Any]) -> tuple[str, str | None]:
    """Return a (preview_text, media_url) tuple for an inbound Wildfire payload."""
    payload_type = payload.get("type", 0)
    media_url = _pick_media_url(payload)

    if payload_type == CONTENT_TYPE_TEXT:
        return payload.get("searchableContent") or payload.get("content") or "", None
    if payload_type == CONTENT_TYPE_VOICE:
        duration = payload.get("duration", 0)
        suffix = f" {duration}s" if duration else ""
        return f"[语音{suffix}]", media_url
    if payload_type == CONTENT_TYPE_IMAGE:
        return "[图片]", media_url
    if payload_type == CONTENT_TYPE_VIDEO:
        return "[视频]", media_url
    if payload_type == CONTENT_TYPE_FILE:
        name = payload.get("searchableContent") or "文件"
        return f"[文件] {name}", media_url

    return payload.get("searchableContent") or f"[暂不支持的消息类型: {payload_type}]", media_url


def is_group_conversation(conv: dict[str, Any]) -> bool:
    return conv.get("type") in (CONVERSATION_TYPE_GROUP, CONVERSATION_TYPE_CHANNEL)


def extract_mention_targets(payload: dict[str, Any]) -> list[str]:
    """Return the user IDs in ``payload``'s @mention metadata.

    Wildfire clients put the list under ``mentionedTarget`` (singular); the
    server SDK and some gateways emit ``mentionedTargets`` (plural). Accept
    both, plus a comma/space-separated string, so a mention is never missed
    because of a field-name mismatch.
    """
    raw = payload.get("mentionedTarget")
    if raw is None:
        raw = payload.get("mentionedTargets")
    if raw is None:
        raw = payload.get("mentioned_target")
    if isinstance(raw, str):
        raw = [part for part in re.split(r"[,\s]+", raw) if part]
    if not isinstance(raw, (list, tuple, set)):
        return []
    return [str(item) for item in raw if str(item).strip()]


def is_mention(robot_id: str, payload: dict[str, Any]) -> bool:
    """Return True if the message mentions the robot."""
    mentioned_type = payload.get("mentionedType", 0)
    if mentioned_type == 2:  # mention all
        return True
    return mentioned_type == 1 and str(robot_id) in extract_mention_targets(payload)


def extract_quote(payload: dict[str, Any]) -> dict[str, Any] | None:
    """Decode the quoted-message metadata a Wildfire client puts in the payload.

    Reply/quote info is base64-encoded JSON in ``binaryContent`` (the
    robot-gateway exposes it as ``base64edData``): ``{"quote": {"u", "i",
    "n", "d"}}`` where ``i`` is the quoted message's sender ID. Returns the
    inner quote dict, or None when the payload carries no quote.
    """
    # Only text messages carry quote metadata; other types put raw media bytes
    # in binaryContent, which must not be decoded as JSON on every message.
    if payload.get("type") != CONTENT_TYPE_TEXT:
        return None
    raw = (
        payload.get("binaryContent")
        or payload.get("base64edData")
        or payload.get("localBinaryContent")
    )
    if not raw:
        return None
    try:
        if isinstance(raw, str):
            data = base64.b64decode(raw)
        elif isinstance(raw, (bytes, bytearray)):
            data = bytes(raw)
        else:
            data = bytes(raw)
        text = data.decode("utf-8", errors="ignore")
        # Clients may append trailing bytes; the JSON object ends at the last '}'.
        end = text.rfind("}")
        if end < 0:
            return None
        obj = json.loads(text[: end + 1])
        if not isinstance(obj, dict):
            return None
        quote = obj.get("quote", obj)
        if not isinstance(quote, dict) or not quote:
            return None
        return quote
    except Exception:  # noqa: BLE001 - malformed quote must never drop the message
        logger.debug("Failed to decode Wildfire quote metadata", exc_info=True)
        return None


def is_reply_to_bot(robot_id: str, payload: dict[str, Any]) -> bool:
    """Return True when this message quotes/replies to one of the robot's messages.

    Replying to the bot is how users answer its exec-approval prompt (the
    prompt says "Reply /approve"), so it must count as being addressed even
    without an @mention.
    """
    quote = extract_quote(payload)
    if not quote:
        return False
    sender = quote.get("i") or quote.get("sender") or quote.get("from")
    return bool(sender) and str(sender) == str(robot_id)


_MENTION_PREFIX_RE = re.compile(r"^\s*(?:@\S+\s+)+")


def strip_bot_mention(
    text: str,
    payload: dict[str, Any],
    robot_id: str,
    bot_names: tuple[str, ...] | list[str] = (),
) -> str:
    """Remove the robot's own @mention from an inbound group message.

    Wildfire clients put the mention literally in ``searchableContent``
    (``"@机器人 /approve"``), and Hermes' command parser only recognizes a
    slash command when the text *starts* with ``/``. Without this rewrite
    ``/approve`` after an @mention is treated as ordinary chat text and the
    pending exec approval never resolves.

    Only the robot's own mention is removed (display name from ``getProfile``
    and the raw robot ID). When the display name is unknown, a narrow fallback
    strips leading @token(s) only if what remains is a slash command.
    """
    if not text or not is_mention(robot_id, payload):
        return text

    names = [str(name).strip() for name in (*bot_names, robot_id) if str(name).strip()]
    cleaned = text
    for name in names:
        # Require a boundary so "@机器人" does not eat a prefix of "@机器人助手".
        cleaned = re.sub(
            rf"@{re.escape(name)}(?=\s|$|[/，,。.!！?？:：])",
            "",
            cleaned,
        )
    if cleaned != text:
        cleaned = cleaned.lstrip()
        if not cleaned.strip():
            # A bare "@机器人" ping has no text left; keep the original so the
            # turn still carries something instead of an empty message.
            return text
        return re.sub(r"[ \t]{2,}", " ", cleaned)

    # Unknown display name (getProfile failed or the text uses an alias): only
    # rewrite the mention-prefixed command form, never ordinary prose.
    match = _MENTION_PREFIX_RE.match(text)
    if match:
        rest = text[match.end() :]
        if rest.lstrip().startswith("/"):
            return rest.lstrip()
    return text


def leading_slash_command(text: str) -> str | None:
    """Return the command name when *text* starts with ``/cmd`` (else None).

    Mirrors ``MessageEvent.get_command`` so the adapter can recognize
    commands before Hermes does (mention gating happens first).
    """
    stripped = (text or "").lstrip()
    if not stripped.startswith("/"):
        return None
    token = stripped.split(maxsplit=1)[0][1:].split("@", 1)[0].lower()
    # Like MessageEvent.get_command: a slash token containing "/" is a path,
    # not a command (e.g. "/etc/passwd").
    if "/" in token:
        return None
    return token or None


def should_respond_to_group(
    text: str,
    robot_id: str,
    payload: dict[str, Any],
    require_mention: bool,
    help_keywords: list[str],
    keyword_triggers: bool = False,
    addressed: bool = False,
) -> bool:
    """Apply group chat filtering rules.

    Default behaviour is **mention-only**: a group message must mention the
    robot, quote one of its messages, or be explicitly marked as addressed by
    the caller (e.g. a pending approval command). ``keyword_triggers``
    (``WILDFIRE_GROUP_KEYWORD_TRIGGERS``) explicitly re-enables the legacy
    "? / help keyword" triggers, which fire without an @mention and are
    therefore opt-in. ``require_mention=False`` still means "answer every
    group message" (explicit opt-out).
    """
    if addressed or is_mention(robot_id, payload):
        return True
    if not require_mention:
        return True
    if not keyword_triggers:
        return False
    stripped = (text or "").strip()
    if re.search(r"[?？]$", stripped):
        return True
    lower = stripped.lower()
    return any(kw.lower() in lower for kw in help_keywords if kw)


def build_session_source(
    build_source_fn: Any,
    sender: str,
    conv: dict[str, Any],
    message_id: str | None,
    robot_id: str,
) -> Any:
    """Build a Hermes SessionSource from a Wildfire push message.

    ``chat_id`` is formatted as ``user:<id>`` or ``group:<id>`` so that
    ``parse_target`` can correctly reconstruct the Wildfire conversation when
    Hermes later calls ``send(chat_id, ...)``.

    For single chats, Wildfire's ``conv.target`` is usually the robot itself
    (the recipient), so the reply target must be ``sender``. For groups, the
    reply target is the group ID in ``conv.target``.
    """
    is_group = is_group_conversation(conv)
    chat_type = "group" if is_group else "dm"

    if is_group:
        raw_target = conv.get("target", "")
        chat_id = f"group:{raw_target}"
    else:
        # In a DM the other party is the message sender; conv.target is the
        # robot receiving the message.
        raw_target = sender
        chat_id = f"user:{sender}"

    # Use a stable thread_id for group conversations so Hermes keeps one
    # session per group; for DMs keep thread_id None so the session is keyed
    # by chat_id + user_id.
    thread_id = chat_id if is_group else None

    return build_source_fn(
        chat_id=chat_id,
        chat_name=str(raw_target),
        chat_type=chat_type,
        user_id=str(sender),
        user_name=str(sender),
        thread_id=thread_id,
        message_id=message_id,
    )


def infer_message_type(payload_type: int, MessageTypeCls: Any) -> Any:
    """Map a Wildfire payload content type to the corresponding Hermes MessageType.

    Falls back to ``MessageTypeCls.TEXT`` for unknown/unsupported types so
    the message is never dropped — a text placeholder is always better than
    a silently swallowed message.
    """
    _MAPPING: dict[int, Any] = {
        CONTENT_TYPE_TEXT: MessageTypeCls.TEXT,
        CONTENT_TYPE_IMAGE: MessageTypeCls.PHOTO,
        CONTENT_TYPE_VOICE: MessageTypeCls.VOICE,
        CONTENT_TYPE_VIDEO: MessageTypeCls.VIDEO,
        CONTENT_TYPE_FILE: MessageTypeCls.DOCUMENT,
    }
    return _MAPPING.get(payload_type, MessageTypeCls.TEXT)


def build_message_event(
    MessageEventCls: Any,
    MessageTypeCls: Any,
    source: Any,
    text: str,
    message_id: str | None,
    media_urls: list[str] | None = None,
    raw_message: dict[str, Any] | None = None,
    message_type: Any = None,
    media_types: list[str] | None = None,
) -> Any:
    """Construct a Hermes MessageEvent from a Wildfire inbound message.

    When *message_type* is not provided the type is inferred from the
    ``raw_message`` payload if available, defaulting to ``TEXT``.
    """
    if message_type is None and raw_message is not None:
        payload = raw_message.get("payload") or {}
        message_type = infer_message_type(payload.get("type", 0), MessageTypeCls)
    return MessageEventCls(
        text=text,
        message_type=message_type or MessageTypeCls.TEXT,
        source=source,
        message_id=message_id or "",
        media_urls=list(media_urls or []),
        media_types=list(media_types or []),
        raw_message=raw_message,
        timestamp=datetime.now(),
    )
