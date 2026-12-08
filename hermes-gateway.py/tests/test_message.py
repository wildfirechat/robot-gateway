from hermes_wildfire.message import (
    APPROVAL_COMMANDS,
    CONTENT_TYPE_FILE,
    CONTENT_TYPE_IMAGE,
    CONTENT_TYPE_STREAMING_GENERATED,
    CONTENT_TYPE_STREAMING_GENERATING,
    CONTENT_TYPE_TEXT,
    CONTENT_TYPE_TYPING,
    CONTENT_TYPE_VIDEO,
    MEDIA_TYPE_FILE,
    MEDIA_TYPE_IMAGE,
    MEDIA_TYPE_VIDEO,
    TYPING_VOICE,
    build_conversation,
    build_file_payload,
    build_image_payload,
    build_session_source,
    build_streaming_generated_payload,
    build_streaming_generating_payload,
    build_text_payload,
    build_typing_payload,
    build_video_payload,
    extract_mention_targets,
    extract_message_text,
    extract_quote,
    is_mention,
    is_reply_to_bot,
    leading_slash_command,
    parse_target,
    should_respond_to_group,
    strip_bot_mention,
)


def test_parse_target_user():
    t = parse_target("user:alice")
    assert t.id == "alice"
    assert not t.is_group


def test_parse_target_group():
    t = parse_target("group:team-a")
    assert t.id == "team-a"
    assert t.is_group


def test_parse_target_bare():
    t = parse_target("alice")
    assert t.id == "alice"
    assert not t.is_group


def test_build_text_payload():
    p = build_text_payload("hello")
    assert p["type"] == CONTENT_TYPE_TEXT
    assert p["searchableContent"] == "hello"
    assert p["persistFlag"] == 3


def test_build_image_payload():
    p = build_image_payload("http://example.com/a.png")
    assert p["type"] == CONTENT_TYPE_IMAGE
    assert p["remoteMediaUrl"] == "http://example.com/a.png"
    assert p["mediaType"] == MEDIA_TYPE_IMAGE


def test_build_video_payload():
    p = build_video_payload("http://example.com/a.mp4", duration=12)
    assert p["type"] == CONTENT_TYPE_VIDEO
    assert p["mediaType"] == MEDIA_TYPE_VIDEO
    assert '"duration": 12' in p["content"]


def test_build_file_payload():
    p = build_file_payload("http://example.com/report.pdf", "report.pdf", 1024)
    assert p["type"] == CONTENT_TYPE_FILE
    assert p["searchableContent"] == "report.pdf"
    assert p["content"] == "1024"
    assert p["mediaType"] == MEDIA_TYPE_FILE


def test_extract_text():
    text, url = extract_message_text({"type": CONTENT_TYPE_TEXT, "searchableContent": "hi"})
    assert text == "hi"
    assert url is None


def test_extract_image():
    text, url = extract_message_text(
        {"type": CONTENT_TYPE_IMAGE, "remoteMediaUrl": "http://x/a.png"}
    )
    assert "图片" in text
    assert url == "http://x/a.png"


def test_group_mention_triggers():
    payload = {"mentionedType": 1, "mentionedTarget": ["robot1"]}
    assert should_respond_to_group("hi", "robot1", payload, True, ["帮"])


def test_group_question_does_not_trigger_by_default():
    payload = {"mentionedType": 0}
    assert not should_respond_to_group("你好？", "robot1", payload, True, ["帮"])


def test_group_keyword_does_not_trigger_by_default():
    payload = {"mentionedType": 0}
    assert not should_respond_to_group("请帮我", "robot1", payload, True, ["帮", "请"])


def test_group_question_triggers_when_keyword_triggers_enabled():
    payload = {"mentionedType": 0}
    assert should_respond_to_group(
        "你好？", "robot1", payload, True, ["帮"], keyword_triggers=True
    )


def test_group_keyword_triggers_when_keyword_triggers_enabled():
    payload = {"mentionedType": 0}
    assert should_respond_to_group(
        "请帮我", "robot1", payload, True, ["帮", "请"], keyword_triggers=True
    )


def test_group_require_mention_blocks():
    payload = {"mentionedType": 0}
    assert not should_respond_to_group("hello", "robot1", payload, True, ["帮"])


def test_group_require_mention_false_allows_every_message():
    payload = {"mentionedType": 0}
    assert should_respond_to_group("hello", "robot1", payload, False, ["帮"])


def test_build_streaming_generating_payload():
    p = build_streaming_generating_payload("hello", "stream-123")
    assert p["type"] == CONTENT_TYPE_STREAMING_GENERATING
    assert p["searchableContent"] == "hello"
    assert p["content"] == "stream-123"
    assert p["persistFlag"] == 3


def test_build_streaming_generated_payload():
    p = build_streaming_generated_payload("hello world", "stream-123")
    assert p["type"] == CONTENT_TYPE_STREAMING_GENERATED
    assert p["searchableContent"] == "hello world"
    assert p["content"] == "stream-123"
    assert p["persistFlag"] == 3


def test_build_typing_payload_defaults_to_text():
    p = build_typing_payload()
    assert p["type"] == CONTENT_TYPE_TYPING
    assert p["content"] == "0"
    assert p["persistFlag"] == 4


def test_build_typing_payload_voice():
    p = build_typing_payload(TYPING_VOICE)
    assert p["type"] == CONTENT_TYPE_TYPING
    assert p["content"] == "1"
    assert p["persistFlag"] == 4


def _fake_build_source(**kwargs):
    return type("Source", (), kwargs)()


def test_build_session_source_for_dm():
    # Wildfire push for a DM usually has conv.target == robot_id (the
    # recipient), not the sender. The adapter must use sender as reply target.
    source = build_session_source(
        _fake_build_source,
        sender="alice",
        conv={"type": 0, "target": "robot1", "line": 0},
        message_id="msg-1",
        robot_id="robot1",
    )
    assert source.chat_id == "user:alice"
    assert source.chat_name == "alice"
    assert source.chat_type == "dm"
    assert source.user_id == "alice"
    assert source.thread_id is None
    assert source.message_id == "msg-1"

    # Replies must route back to the sender, not to the robot itself.
    target = parse_target(source.chat_id)
    conv = build_conversation(target)
    assert conv == {"type": 0, "target": "alice", "line": 0}


def test_build_session_source_for_group():
    source = build_session_source(
        _fake_build_source,
        sender="alice",
        conv={"type": 1, "target": "team-a", "line": 0},
        message_id="msg-2",
        robot_id="robot1",
    )
    assert source.chat_id == "group:team-a"
    assert source.chat_name == "team-a"
    assert source.chat_type == "group"
    assert source.user_id == "alice"
    assert source.thread_id == "group:team-a"
    assert source.message_id == "msg-2"

    # Replies must route back to the same group conversation.
    target = parse_target(source.chat_id)
    conv = build_conversation(target)
    assert conv == {"type": 1, "target": "team-a", "line": 0}


# ---------------------------------------------------------------------------
# Group mention / approval normalization
# ---------------------------------------------------------------------------


def test_extract_mention_targets_accepts_singular_and_plural():
    assert extract_mention_targets({"mentionedTarget": ["u1", "u2"]}) == ["u1", "u2"]
    assert extract_mention_targets({"mentionedTargets": ["u1"]}) == ["u1"]
    assert extract_mention_targets({"mentionedTarget": "u1, u2"}) == ["u1", "u2"]
    assert extract_mention_targets({}) == []


def test_is_mention_matches_plural_field():
    payload = {"mentionedType": 1, "mentionedTargets": ["robot1"]}
    assert is_mention("robot1", payload)
    assert not is_mention("robot2", payload)


def test_strip_bot_mention_turns_mentioned_command_into_plain_command():
    payload = {"mentionedType": 1, "mentionedTarget": ["robot1"]}
    assert (
        strip_bot_mention("@机器人 /approve", payload, "robot1", bot_names=("机器人",))
        == "/approve"
    )
    assert (
        strip_bot_mention("@机器人  /deny all", payload, "robot1", bot_names=("机器人",))
        == "/deny all"
    )


def test_strip_bot_mention_falls_back_when_display_name_unknown():
    payload = {"mentionedType": 1, "mentionedTarget": ["robot1"]}
    assert strip_bot_mention("@机器人 /approve", payload, "robot1") == "/approve"


def test_strip_bot_mention_does_not_touch_prose_without_display_name():
    payload = {"mentionedType": 1, "mentionedTarget": ["robot1"]}
    assert strip_bot_mention("@机器人 你好", payload, "robot1") == "@机器人 你好"


def test_strip_bot_mention_keeps_bare_ping():
    payload = {"mentionedType": 1, "mentionedTarget": ["robot1"]}
    # Nothing left after removing the mention: keep the ping so the turn is not empty.
    assert strip_bot_mention("@机器人", payload, "robot1", bot_names=("机器人",)) == "@机器人"
    assert strip_bot_mention("@机器人   ", payload, "robot1", bot_names=("机器人",)) == "@机器人   "


def test_strip_bot_mention_ignores_unmentioned_messages():
    assert strip_bot_mention("@机器人 /approve", {"mentionedType": 0}, "robot1") == (
        "@机器人 /approve"
    )


def test_strip_bot_mention_requires_boundary():
    payload = {"mentionedType": 1, "mentionedTarget": ["robot1"]}
    # Display name "机器人" must not eat the prefix of a longer mention.
    assert (
        strip_bot_mention("@机器人助手 你好", payload, "robot1", bot_names=("机器人",))
        == "@机器人助手 你好"
    )


def test_strip_bot_mention_removes_mid_sentence_mention():
    payload = {"mentionedType": 1, "mentionedTarget": ["robot1"]}
    assert (
        strip_bot_mention("请 @机器人 帮忙总结", payload, "robot1", bot_names=("机器人",))
        == "请 帮忙总结"
    )


def test_leading_slash_command():
    assert leading_slash_command("/approve") == "approve"
    assert leading_slash_command("  /deny all") == "deny"
    assert leading_slash_command("/Approve@robot1") == "approve"
    assert leading_slash_command("@机器人 /approve") is None
    assert leading_slash_command("hello /approve") is None
    assert leading_slash_command("/etc/passwd") is None
    assert leading_slash_command("") is None


def test_approval_command_set_is_exact():
    assert "approve" in APPROVAL_COMMANDS
    assert "deny" in APPROVAL_COMMANDS
    assert "new" not in APPROVAL_COMMANDS


def _quote_payload(sender_id: str, text: str = "/approve") -> dict:
    import base64
    import json

    quote = json.dumps(
        {"quote": {"u": 123, "i": sender_id, "n": "Hermes", "d": "原文摘要"}}
    ).encode()
    return {
        "type": 1,
        "searchableContent": text,
        "binaryContent": base64.b64encode(quote).decode(),
    }


def test_extract_quote_decodes_binary_content():
    quote = extract_quote(_quote_payload("robot1"))
    assert quote is not None
    assert quote["i"] == "robot1"
    assert quote["u"] == 123


def test_extract_quote_decodes_base64ed_data():
    payload = _quote_payload("robot1")
    payload["base64edData"] = payload.pop("binaryContent")
    assert extract_quote(payload)["i"] == "robot1"


def test_extract_quote_tolerates_garbage():
    assert extract_quote({"binaryContent": "not-base64!!!"}) is None
    assert extract_quote({"binaryContent": "e30="}) is None  # "{}"
    assert extract_quote({}) is None


def test_is_reply_to_bot():
    assert is_reply_to_bot("robot1", _quote_payload("robot1"))
    assert not is_reply_to_bot("robot1", _quote_payload("someone-else"))
    assert not is_reply_to_bot("robot1", {"type": 1, "searchableContent": "/approve"})


def test_group_addressed_bypasses_mention_gate():
    payload = {"mentionedType": 0}
    assert not should_respond_to_group("/approve", "robot1", payload, True, [])
    assert should_respond_to_group(
        "/approve", "robot1", payload, True, [], addressed=True
    )
