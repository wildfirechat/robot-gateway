import test from "node:test";
import assert from "node:assert/strict";
import { AccessControl } from "../dist/access.js";
import { loadConfigFromEnv } from "../dist/config.js";

function makeAccess(env = {}) {
  const config = loadConfigFromEnv({
    WILDFIRE_ROBOT_ID: "robot-1",
    WILDFIRE_ROBOT_SECRET: "secret",
    ...env,
  });
  const access = new AccessControl(config);
  access.setOwner("owner-1");
  return { access, config };
}

test("fail-closed defaults: only owner can DM, no groups", () => {
  const { access } = makeAccess();
  assert.equal(access.authorize("owner-1", false, "robot-1").allowed, true);
  assert.equal(access.authorize("stranger", false, "robot-1").allowed, false);
  assert.equal(access.authorize("owner-1", true, "group-1").allowed, false);
});

test("private whitelist admits listed users", () => {
  const { access } = makeAccess({ WILDFIRE_ALLOWED_USERS: "alice,bob" });
  assert.equal(access.authorize("alice", false, "robot-1").allowed, true);
  assert.equal(access.authorize("bob", false, "robot-1").allowed, true);
  assert.equal(access.authorize("carol", false, "robot-1").allowed, false);
});

test("groups require explicit allowlist; sender whitelist is optional", () => {
  const { access } = makeAccess({ WILDFIRE_ALLOWED_GROUPS: "group-1" });
  assert.equal(access.authorize("alice", true, "group-1").allowed, true);
  assert.equal(access.authorize("alice", true, "group-2").allowed, false);

  const { access: restricted } = makeAccess({
    WILDFIRE_ALLOWED_GROUPS: "group-1",
    WILDFIRE_GROUP_ALLOWED_USERS: "alice",
    WILDFIRE_ADMIN_USERS: "admin-1",
  });
  assert.equal(restricted.authorize("alice", true, "group-1").allowed, true);
  assert.equal(restricted.authorize("bob", true, "group-1").allowed, false);
  // owner / admin 不受群内发送者白名单限制
  assert.equal(restricted.authorize("owner-1", true, "group-1").allowed, true);
  assert.equal(restricted.authorize("admin-1", true, "group-1").allowed, true);
});

test("allow-all flag bypasses whitelists", () => {
  const { access } = makeAccess({ WILDFIRE_ALLOW_ALL_USERS: "true" });
  assert.equal(access.authorize("anyone", false, "robot-1").allowed, true);
  assert.equal(access.authorize("anyone", true, "any-group").allowed, true);
});

test("isAdmin: owner + configured admins", () => {
  const { access } = makeAccess({ WILDFIRE_ADMIN_USERS: "admin-1" });
  assert.equal(access.isAdmin("owner-1"), true);
  assert.equal(access.isAdmin("admin-1"), true);
  assert.equal(access.isAdmin("alice"), false);
});

test("rate limit uses a 60s sliding window per key", () => {
  const { access } = makeAccess({ WILDFIRE_RATE_LIMIT_PER_MINUTE: "2" });
  assert.equal(access.checkRateLimit("k", false), true);
  assert.equal(access.checkRateLimit("k", false), true);
  assert.equal(access.checkRateLimit("k", false), false);
  assert.equal(access.checkRateLimit("other", false), true);
  // 群限流独立配置
  const { access: groupAccess } = makeAccess({ WILDFIRE_GROUP_RATE_LIMIT_PER_MINUTE: "1" });
  assert.equal(groupAccess.checkRateLimit("g", true), true);
  assert.equal(groupAccess.checkRateLimit("g", true), false);
});

test("rate limit 0 disables the check", () => {
  const { access } = makeAccess({ WILDFIRE_RATE_LIMIT_PER_MINUTE: "0" });
  for (let i = 0; i < 50; i++) assert.equal(access.checkRateLimit("k", false), true);
});
