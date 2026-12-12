import { describe, expect, it } from "vitest";
import { REDACTED, SecretRedactor } from "./redact.js";

describe("SecretRedactor", () => {
  it("passes output through untouched while there are no secrets", () => {
    const r = new SecretRedactor();
    expect(r.push("hello")).toBe("hello");
    expect(r.flush()).toBe("");
  });

  it("masks a secret split across any two chunks", () => {
    const secret = "abc-SECRET-123";
    const text = `echo: ${secret}\r\nnext line`;
    for (let cut = 0; cut <= text.length; cut++) {
      const r = new SecretRedactor();
      r.add(secret);
      const out = r.push(text.slice(0, cut)) + r.push(text.slice(cut)) + r.flush();
      expect(out).toBe(`echo: ${REDACTED}\r\nnext line`);
    }
  });

  it("releases a held tail once later output shows it is not the secret", () => {
    const r = new SecretRedactor();
    r.add("SECRET");
    expect(r.push("a SEC")).toBe("a ");
    expect(r.hasHeld()).toBe(true);
    expect(r.push("OND")).toBe("SECOND");
    expect(r.flush()).toBe("");
  });

  it("at the end, a tail that may still be a secret's start is masked, not released", () => {
    const r = new SecretRedactor();
    r.add("SECRET");
    expect(r.push("echo SECR")).toBe("echo ");
    expect(r.flush()).toBe(REDACTED);
  });

  it("masks the longer of overlapping secrets whole", () => {
    const r = new SecretRedactor();
    r.add("KEY");
    r.add("KEY-AND-MORE");
    expect(r.push("x KEY-AND-MORE y KEY z") + r.flush()).toBe(`x ${REDACTED} y ${REDACTED} z`);
  });
});
