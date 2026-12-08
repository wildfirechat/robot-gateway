import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import {
  ConfigError,
  describeConfig,
  expandHome,
  loadConfigFromEnv,
  resolveWorkspace,
} from "../dist/config.js";

const MINIMAL = {
  WILDFIRE_ROBOT_ID: "robot-1",
  WILDFIRE_ROBOT_SECRET: "secret",
};

test("minimal config applies sane defaults", () => {
  const config = loadConfigFromEnv({ ...MINIMAL });
  assert.equal(config.gatewayUrl, "ws://127.0.0.1:8884/robot/gateway");
  assert.equal(config.requireMention, true);
  assert.equal(config.allowAllUsers, false);
  assert.equal(config.rateLimitPerMinute, 20);
  assert.equal(config.groupRateLimitPerMinute, 60);
  assert.equal(config.streamThrottleMs, 300);
  assert.equal(config.maxSessions, 20);
  assert.equal(config.groupContextLimit, 20);
  assert.equal(config.media.allowPrivateHosts, true);
  assert.equal(config.workspaceMode, "global");
  assert.match(config.statusFile, /gateway-status\.json$/);
});

test("missing required values raise ConfigError with all problems", () => {
  assert.throws(
    () => loadConfigFromEnv({}),
    (err) => {
      assert.equal(err instanceof ConfigError, true);
      assert.equal(err.problems.length, 2);
      assert.match(err.message, /WILDFIRE_ROBOT_ID/);
      assert.match(err.message, /WILDFIRE_ROBOT_SECRET/);
      return true;
    }
  );
});

test("invalid values are reported, not silently accepted", () => {
  assert.throws(
    () =>
      loadConfigFromEnv({
        ...MINIMAL,
        WILDFIRE_GATEWAY_URL: "http://example.com",
        WILDFIRE_REQUIRE_MENTION: "maybe",
        WILDFIRE_STREAM_THROTTLE_MS: "1",
        WILDFIRE_LOG_LEVEL: "verbose",
        WILDFIRE_WORKSPACE_MODE: "elsewhere",
        WILDFIRE_THINKING_LEVEL: "ultra",
        WILDFIRE_NO_TOOLS: "none",
        WILDFIRE_WORKSPACE_MAP: "{not json}",
      }),
    (err) => {
      assert.equal(err instanceof ConfigError, true);
      assert.ok(err.problems.length >= 7, `expected >=7 problems, got ${err.problems.length}`);
      return true;
    }
  );
});

test("lists, booleans and integers are parsed", () => {
  const config = loadConfigFromEnv({
    ...MINIMAL,
    WILDFIRE_ALLOWED_USERS: "alice, bob ,,carol",
    WILDFIRE_ALLOWED_GROUPS: "g1,g2",
    WILDFIRE_ALLOW_ALL_USERS: "yes",
    WILDFIRE_RATE_LIMIT_PER_MINUTE: "0",
    WILDFIRE_REQUIRE_MENTION: "false",
    WILDFIRE_GROUP_KEYWORD_TRIGGERS: "true",
    WILDFIRE_HELP_KEYWORDS: "帮, 请 ,分析",
    WILDFIRE_TOOLS: "read,bash",
  });
  assert.deepEqual(config.allowedUsers, ["alice", "bob", "carol"]);
  assert.deepEqual(config.allowedGroups, ["g1", "g2"]);
  assert.equal(config.allowAllUsers, true);
  assert.equal(config.rateLimitPerMinute, 0);
  assert.equal(config.requireMention, false);
  assert.equal(config.groupKeywordTriggers, true);
  assert.deepEqual(config.helpKeywords, ["帮", "请", "分析"]);
  assert.deepEqual(config.tools, ["read", "bash"]);
});

test("workspace modes resolve as documented", () => {
  const temp = path.join(process.cwd(), ".test-tmp", "workspace-test");
  const globalConfig = loadConfigFromEnv({
    ...MINIMAL,
    WILDFIRE_WORKSPACE: temp,
    WILDFIRE_ALLOWED_ROOTS: temp,
  });
  assert.equal(resolveWorkspace(globalConfig, "wildfire:group:g1"), temp);

  const perSession = loadConfigFromEnv({
    ...MINIMAL,
    WILDFIRE_WORKSPACE_MODE: "per-session",
    WILDFIRE_WORKSPACE_DIR: path.join(temp, "ws"),
    WILDFIRE_ALLOWED_ROOTS: temp,
  });
  assert.equal(
    resolveWorkspace(perSession, "wildfire:group:g1"),
    path.join(temp, "ws", "wildfire_group_g1")
  );

  const mapped = loadConfigFromEnv({
    ...MINIMAL,
    WILDFIRE_WORKSPACE_MODE: "mapped",
    WILDFIRE_WORKSPACE: temp,
    WILDFIRE_ALLOWED_ROOTS: temp,
    WILDFIRE_WORKSPACE_MAP: JSON.stringify({
      "wildfire:group:g1": path.join(temp, "one"),
    }),
  });
  assert.equal(resolveWorkspace(mapped, "wildfire:group:g1"), path.join(temp, "one"));
  assert.equal(resolveWorkspace(mapped, "wildfire:group:unknown"), temp);
  // allowedRoots 之外的映射回退到全局 workspace（安全围栏）
  const outside = loadConfigFromEnv({
    ...MINIMAL,
    WILDFIRE_WORKSPACE_MODE: "mapped",
    WILDFIRE_WORKSPACE: temp,
    WILDFIRE_ALLOWED_ROOTS: temp,
    WILDFIRE_WORKSPACE_MAP: JSON.stringify({ "wildfire:group:g2": "/etc" }),
  });
  assert.equal(resolveWorkspace(outside, "wildfire:group:g2"), temp);
});

test("expandHome and describeConfig mask the secret", () => {
  assert.equal(expandHome("~/x", "/home/u"), path.join("/home/u", "x"));
  assert.equal(expandHome("~", "/home/u"), "/home/u");
  assert.equal(expandHome("/abs", "/home/u"), "/abs");
  const config = loadConfigFromEnv({ ...MINIMAL });
  const described = describeConfig(config);
  assert.equal(described.robotSecret, "***");
  assert.equal(described.robotId, "robot-1");
  assert.ok(!JSON.stringify(described).includes("secret\""), "secret value must not leak");
});

test("home-relative paths expand against the provided home", () => {
  const config = loadConfigFromEnv({
    ...MINIMAL,
    WILDFIRE_STATE_DIR: path.join(os.homedir(), ".pi", "wildfire"),
  });
  assert.equal(config.stateDir, path.join(os.homedir(), ".pi", "wildfire"));
});
