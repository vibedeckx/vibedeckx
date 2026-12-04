import { describe, it, expect } from "vitest";
import {
  appendProjectReferences, buildProjectReferencesBlock, referenceAccessAtSend, takeProjectReferencesMarker,
  type ReferencedProject,
} from "./project-references";

const project = (over: Partial<ReferencedProject> = {}): ReferencedProject => ({
  id: "p1", name: "foo", path: "/src/foo", machine: "here", machine_id: "m-here", same_machine: true, ...over,
});
const away = project({ id: "p2", name: "bar", path: "/srv/bar", machine: "mac-mini", machine_id: "m-mac", same_machine: false });

describe("project references block", () => {
  it("gives a same-machine project as a plain local path", () => {
    const block = buildProjectReferencesBlock([project()], []);
    expect(block).toContain('<project name="foo" path="/src/foo" machine="here" access="local" />');
    expect(block).toContain('access="local": a directory on the machine you are running on');
    // Guidance only for the kinds of access actually present.
    expect(block).not.toContain("cross-remote MCP tools");
    expect(block.startsWith("<vprojects>")).toBe(true);
    expect(block.endsWith("</vprojects>")).toBe(true);
  });

  it("judges another machine's project against the grants at send time", () => {
    expect(referenceAccessAtSend(away, ["m-mac"])).toBe("cross_remote");
    expect(referenceAccessAtSend(away, [])).toBe("needs_grant");
    expect(referenceAccessAtSend(project(), [])).toBe("local");

    const granted = buildProjectReferencesBlock([away], ["m-mac"]);
    expect(granted).toContain('<project name="bar" path="/srv/bar" machine="mac-mini" machine_id="m-mac" access="cross_remote" />');
    // The machine chip was removed after the pick: say so rather than promise access.
    const revoked = buildProjectReferencesBlock([away], []);
    expect(revoked).toContain('access="needs_grant" />');
    expect(revoked).toContain("Remote access");
  });

  it("appends after existing content and leaves it alone when nothing is picked", () => {
    expect(appendProjectReferences("hi", [], [])).toBe("hi");
    expect(appendProjectReferences("hi", [project()], []) as string).toMatch(/^hi\n\n<vprojects>/);
    expect(appendProjectReferences("", [project()], []) as string).toMatch(/^<vprojects>/);
    const parts = appendProjectReferences([{ type: "text", text: "hi" }], [project()], []);
    expect(parts).toHaveLength(2);
  });

  it("round-trips through the transcript marker, escaping attribute text", () => {
    const odd = project({ name: 'a "b" <c> & d', path: "/src/x y" });
    const sent = appendProjectReferences("look at these", [odd, away], ["m-mac"]) as string;
    const taken = takeProjectReferencesMarker(sent);
    expect(taken.text).toBe("look at these");
    expect(taken.refs).toEqual([
      { name: 'a "b" <c> & d', path: "/src/x y", machine: "here", local: true },
      { name: "bar", path: "/srv/bar", machine: "mac-mini", local: false },
    ]);
  });

  it("reports no marker for ordinary text", () => {
    expect(takeProjectReferencesMarker("plain")).toEqual({ text: "plain", refs: null });
  });
});
