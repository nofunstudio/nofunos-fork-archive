import { assert, describe, it } from "@effect/vitest";
import * as Duration from "effect/Duration";

import { httpHasDeadline, resolveRequestDeadline, rpcHasDeadline } from "./requestDeadline.ts";

describe("resolveRequestDeadline", () => {
  it("defaults to 30 seconds and can be changed or turned off", () => {
    assert.strictEqual(Duration.toMillis(resolveRequestDeadline({})!), 30_000);
    assert.strictEqual(
      Duration.toMillis(resolveRequestDeadline({ T3CODE_REQUEST_TIMEOUT_SECONDS: "12" })!),
      12_000,
    );
    assert.isUndefined(resolveRequestDeadline({ T3CODE_REQUEST_TIMEOUT_SECONDS: "0" }));
    assert.isUndefined(resolveRequestDeadline({ T3CODE_REQUEST_TIMEOUT_SECONDS: "off" }));
    // A typo must not quietly remove the protection.
    assert.strictEqual(
      Duration.toMillis(resolveRequestDeadline({ T3CODE_REQUEST_TIMEOUT_SECONDS: "soon" })!),
      30_000,
    );
  });
});

describe("rpcHasDeadline", () => {
  it("bounds short unary calls and leaves subscriptions and long operations alone", () => {
    assert.isTrue(rpcHasDeadline("server.getConfig", false));
    assert.isTrue(rpcHasDeadline("orchestration.getThreadProjection", false));
    assert.isFalse(rpcHasDeadline("server.getConfig", true));
    assert.isFalse(rpcHasDeadline("server.reclaimDatabaseSpace", false));
    assert.isFalse(rpcHasDeadline("git.runStackedAction", false));
    assert.isFalse(rpcHasDeadline("orchestration.launchThread", false));
    assert.isFalse(rpcHasDeadline("provider.installStart", false));
  });
});

describe("httpHasDeadline", () => {
  const request = (url: string, extra: { upgrade?: string; accept?: string } = {}) => ({
    url,
    upgrade: extra.upgrade,
    accept: extra.accept,
  });
  it("bounds ordinary requests but not sockets, event streams, proxies or uploads", () => {
    assert.isTrue(httpHasDeadline(request("/api/environment")));
    assert.isTrue(httpHasDeadline(request("/index.html?x=1")));
    assert.isFalse(httpHasDeadline(request("/ws", { upgrade: "websocket" })));
    assert.isFalse(httpHasDeadline(request("/ws?token=abc")));
    assert.isFalse(httpHasDeadline(request("/mcp")));
    assert.isFalse(httpHasDeadline(request("/api/device-hub/abc/stream")));
    assert.isFalse(httpHasDeadline(request("/api/preview-stream/abc")));
    assert.isFalse(httpHasDeadline(request("/api/attachments/upload/token")));
    assert.isFalse(httpHasDeadline(request("/anything", { accept: "text/event-stream" })));
    // A prefix is a path segment, not a string prefix.
    assert.isTrue(httpHasDeadline(request("/wsx")));
  });
});
