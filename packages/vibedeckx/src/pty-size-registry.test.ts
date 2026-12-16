import { describe, expect, it } from "vitest";
import { PtySizeRegistry, type PtySizeView } from "./pty-size-registry.js";

function page(registry: PtySizeRegistry, processId = "p1") {
  const seen: PtySizeView[] = [];
  const client = registry.attach(processId, (v) => seen.push(v));
  return { client, seen, last: () => seen[seen.length - 1] };
}

describe("PtySizeRegistry", () => {
  it("tells nobody anything until some page claims a size", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    expect(a.seen).toEqual([]);
    expect(b.seen).toEqual([]);
  });

  it("makes the claiming page the driver and every other page a follower", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    a.client.resize(150, 47, true);
    expect(a.last()).toEqual({ cols: 150, rows: 47, owner: "you", answers: true });
    expect(b.last()).toEqual({ cols: 150, rows: 47, owner: "other", answers: false });

    // The last page to act takes over.
    b.client.resize(109, 40, true);
    expect(a.last()).toEqual({ cols: 109, rows: 40, owner: "other", answers: false });
    expect(b.last()).toEqual({ cols: 109, rows: 40, owner: "you", answers: true });
  });

  it("gives a page that attaches later the current size right away", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    a.client.resize(120, 30, true);
    const b = page(r);
    expect(b.seen).toEqual([{ cols: 120, rows: 30, owner: "other", answers: false }]);
  });

  it("does not re-broadcast an unchanged claim from the current driver", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    a.client.resize(100, 30, true);
    a.client.resize(100, 30, true);
    expect(b.seen).toHaveLength(1);
  });

  it("keeps the size but releases ownership when the driver leaves", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    a.client.resize(100, 30, true);
    a.client.detach();
    expect(b.last()).toEqual({ cols: 100, rows: 30, owner: null, answers: true });
    // A follower leaving changes nothing for the others.
    const c = page(r);
    c.client.detach();
    expect(b.seen).toHaveLength(2);
  });

  it("forgets a process once no page is attached", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    a.client.resize(100, 30, true);
    a.client.detach();
    expect(r.size).toBe(0);
    const b = page(r);
    expect(b.seen).toEqual([]);
  });

  it("ignores invalid or implausibly small sizes and claims after detach", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    expect(a.client.resize(0, 24, true)).toBe(false);
    expect(a.client.resize(80.5, 24, true)).toBe(false);
    expect(a.client.resize(80, 99999, true)).toBe(false);
    // What a hidden panel used to measure: never a real terminal.
    expect(a.client.resize(10, 6, true)).toBe(false);
    expect(b.seen).toEqual([]);
    a.client.detach();
    a.client.resize(80, 24, true);
    expect(b.seen).toEqual([]);
  });

  it("keeps processes independent", () => {
    const r = new PtySizeRegistry();
    const a = page(r, "p1");
    const b = page(r, "p2");
    a.client.resize(90, 20, true);
    expect(b.seen).toEqual([]);
  });

  it("honours a plain resize only from the driver", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    expect(a.client.resize(150, 47, true)).toBe(true);
    // The driver's own layout change.
    expect(a.client.resize(140, 45, false)).toBe(true);
    expect(b.last()).toEqual({ cols: 140, rows: 45, owner: "other", answers: false });

    // B takes over; A's late, pre-takeover resize must not win it back.
    expect(b.client.resize(100, 30, true)).toBe(true);
    expect(a.client.resize(141, 45, false)).toBe(false);
    expect(b.last()).toEqual({ cols: 100, rows: 30, owner: "you", answers: true });
  });

  it("lets any page size a terminal nobody has sized yet", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    // A stale tab running an older UI sends no claim flag.
    expect(a.client.resize(120, 40, false)).toBe(true);
    expect(b.last()).toEqual({ cols: 120, rows: 40, owner: "other", answers: false });
    expect(b.client.resize(90, 30, false)).toBe(false);
  });

  it("keeps an unowned size from plain resizes until someone claims", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    a.client.resize(120, 40, true);
    a.client.detach();
    expect(b.client.resize(90, 30, false)).toBe(false);
    expect(b.client.resize(90, 30, true)).toBe(true);
  });

  it("has exactly one page answer terminal queries, also while nobody drives", () => {
    const r = new PtySizeRegistry();
    const a = page(r);
    const b = page(r);
    const c = page(r);
    b.client.resize(100, 30, true);
    expect([a.last().answers, b.last().answers, c.last().answers]).toEqual([false, true, false]);

    // The driver leaves: the earliest page still attached takes the replies.
    b.client.detach();
    expect([a.last().answers, c.last().answers]).toEqual([true, false]);
    // …and hands them on when it leaves too.
    a.client.detach();
    expect(c.last()).toEqual({ cols: 100, rows: 30, owner: null, answers: true });
  });
});
