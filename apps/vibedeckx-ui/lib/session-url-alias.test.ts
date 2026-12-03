// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from "vitest";
import {
  cachedSessionForUrlAlias,
  isSessionUrlAlias,
  readSessionUrlParam,
  rememberSessionUrlAlias,
  sessionUrlAlias,
  sessionUrlParam,
} from "./session-url-alias";

const SERVER = "11111111-2222-3333-4444-555555555555";
const PROJECT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const BARE = "99999999-8888-7777-6666-000000000000";
const REMOTE_ID = `remote-${SERVER}-${PROJECT}-${BARE}`;

describe("sessionUrlAlias", () => {
  // Shared with packages/vibedeckx/src/remote-ids.test.ts — the server resolves
  // aliases it computed itself, so these must match there byte for byte.
  it.each([
    [REMOTE_ID, "lpde1m10"],
    ["remote-a-b-c", "4ng70yxs"],
    ["", "jl67o803"],
    ["x", "fp6jq86t"],
  ])("%s -> %s", (id, alias) => {
    expect(sessionUrlAlias(id)).toBe(alias);
  });

  it("tells aliases from full ids", () => {
    expect(isSessionUrlAlias("lpde1m10")).toBe(true);
    expect(isSessionUrlAlias(REMOTE_ID)).toBe(false);
    expect(isSessionUrlAlias(BARE)).toBe(false);
    expect(isSessionUrlAlias("LPDE1M10")).toBe(false);
  });
});

describe("sessionUrlParam", () => {
  it("aliases remote ids and leaves anything else alone", () => {
    expect(sessionUrlParam(REMOTE_ID)).toBe("lpde1m10");
    expect(sessionUrlParam(BARE)).toBe(BARE);
  });
});

describe("readSessionUrlParam", () => {
  beforeEach(() => window.localStorage.clear());

  it("passes a full id through (old links keep working)", () => {
    expect(readSessionUrlParam(PROJECT, REMOTE_ID)).toEqual({ sessionId: REMOTE_ID, pendingAlias: null });
  });

  it("translates a remembered alias synchronously", () => {
    rememberSessionUrlAlias(PROJECT, REMOTE_ID);
    expect(readSessionUrlParam(PROJECT, "lpde1m10")).toEqual({ sessionId: REMOTE_ID, pendingAlias: null });
  });

  it("asks for resolution when the alias is unknown here", () => {
    expect(readSessionUrlParam(PROJECT, "lpde1m10")).toEqual({ sessionId: null, pendingAlias: "lpde1m10" });
  });

  it("scopes remembered aliases to their project", () => {
    rememberSessionUrlAlias(PROJECT, REMOTE_ID);
    expect(cachedSessionForUrlAlias("other-project", "lpde1m10")).toBeNull();
  });

  it("ignores a cache entry that does not hash back to its alias", () => {
    window.localStorage.setItem("vibedeckx.sessionUrlAliases", JSON.stringify({ [`${PROJECT}:lpde1m10`]: "remote-forged" }));
    expect(cachedSessionForUrlAlias(PROJECT, "lpde1m10")).toBeNull();
  });

  it("treats a missing value as no pin", () => {
    expect(readSessionUrlParam(PROJECT, null)).toEqual({ sessionId: null, pendingAlias: null });
  });
});
