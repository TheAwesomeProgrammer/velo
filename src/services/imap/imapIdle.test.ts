import { describe, it, expect, vi, beforeEach } from "vitest";

const invokeMock = vi.fn();
let eventHandler: ((e: { payload: { watchId: string; kind: string } }) => void) | null = null;

vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, cb: typeof eventHandler) => {
    eventHandler = cb;
    return () => {
      eventHandler = null;
    };
  }),
}));
vi.mock("../db/accounts", () => ({
  getAccount: vi.fn(async (id: string) => ({ id, provider: id.startsWith("gmail") ? "gmail_api" : "imap", auth_method: "password" })),
}));
vi.mock("../oauth/oauthTokenManager", () => ({ ensureFreshToken: vi.fn() }));
vi.mock("./imapConfigBuilder", () => ({ buildImapConfig: vi.fn(() => ({ host: "imap.test" })) }));

import { startImapIdle, stopImapIdle, _resetImapIdleForTests } from "./imapIdle";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("imapIdle", () => {
  beforeEach(() => {
    _resetImapIdleForTests();
    invokeMock.mockReset();
    // imap_idle_watch never resolves while "connected"
    invokeMock.mockImplementation((cmd: string) => (cmd === "imap_idle_watch" ? new Promise(() => {}) : Promise.resolve()));
  });

  it("watches INBOX for IMAP accounts only", async () => {
    await startImapIdle(["acc1", "gmail1"], vi.fn());
    await flush();
    const watchCalls = invokeMock.mock.calls.filter((c) => c[0] === "imap_idle_watch");
    expect(watchCalls).toHaveLength(1);
    expect(watchCalls[0]![1]).toMatchObject({ folder: "INBOX", config: { host: "imap.test" } });
  });

  it("syncs on pushed new mail and on reconnect, not on first ready", async () => {
    const onNewMail = vi.fn();
    await startImapIdle(["acc1"], onNewMail);
    await flush();
    const watchId = invokeMock.mock.calls.find((c) => c[0] === "imap_idle_watch")![1].watchId;

    eventHandler!({ payload: { watchId, kind: "ready" } });
    expect(onNewMail).not.toHaveBeenCalled();

    eventHandler!({ payload: { watchId, kind: "exists" } });
    expect(onNewMail).toHaveBeenCalledWith("acc1");

    eventHandler!({ payload: { watchId, kind: "ready" } });
    expect(onNewMail).toHaveBeenCalledTimes(2);

    eventHandler!({ payload: { watchId: "unknown#1", kind: "exists" } });
    expect(onNewMail).toHaveBeenCalledTimes(2);
  });

  it("stop closes the server connection and ignores later events", async () => {
    const onNewMail = vi.fn();
    await startImapIdle(["acc1"], onNewMail);
    await flush();
    const watchId = invokeMock.mock.calls.find((c) => c[0] === "imap_idle_watch")![1].watchId;

    stopImapIdle();
    expect(invokeMock).toHaveBeenCalledWith("imap_idle_stop", { watchId });
    eventHandler?.({ payload: { watchId, kind: "exists" } });
    expect(onNewMail).not.toHaveBeenCalled();
  });
});
