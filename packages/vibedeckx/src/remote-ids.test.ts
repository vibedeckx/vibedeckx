import { describe, it, expect } from "vitest";
import { embeddedProjectIdOfRemoteSession, parseRemoteRunId, projectIdFromRemoteSessionId } from "./remote-ids.js";

const SERVER = "11111111-2222-3333-4444-555555555555";
const PROJECT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const BARE = "99999999-8888-7777-6666-000000000000";

describe("embeddedProjectIdOfRemoteSession", () => {
  it("reads the project segment", () => {
    expect(embeddedProjectIdOfRemoteSession(`remote-${SERVER}-${PROJECT}-${BARE}`)).toBe(PROJECT);
  });
  it("leaves the worker session tail unanchored", () => {
    expect(embeddedProjectIdOfRemoteSession(`remote-${SERVER}-${PROJECT}-not-a-uuid`)).toBe(PROJECT);
  });
  it("returns null for ids that are not of the remote shape", () => {
    expect(embeddedProjectIdOfRemoteSession(BARE)).toBeNull();
    expect(embeddedProjectIdOfRemoteSession(`remote-short-${PROJECT}-${BARE}`)).toBeNull();
  });
});

describe("projectIdFromRemoteSessionId", () => {
  it("strips the known prefix and suffix", () => {
    expect(projectIdFromRemoteSessionId(`remote-${SERVER}-${PROJECT}-${BARE}`, {
      remoteServerId: SERVER, remoteSessionId: BARE,
    } as never)).toBe(PROJECT);
  });
  it("falls back to the shape parse when remoteInfo does not match the id", () => {
    expect(projectIdFromRemoteSessionId(`remote-${SERVER}-${PROJECT}-${BARE}`, {
      remoteServerId: "other", remoteSessionId: "other",
    } as never)).toBe(PROJECT);
  });
});

describe("parseRemoteRunId", () => {
  it("splits a well-formed run id", () => {
    expect(parseRemoteRunId(`remote-${SERVER}-${PROJECT}-${BARE}`)).toEqual({
      remoteServerId: SERVER, projectId: PROJECT, bareRunId: BARE,
    });
  });
  it("rejects a tail that could become a worker URL path", () => {
    expect(parseRemoteRunId(`remote-${SERVER}-${PROJECT}-x/../path/file-content?path=/etc`)).toBeNull();
  });
});
