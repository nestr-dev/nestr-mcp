import { describe, it, expect } from "vitest";
import { toolDefinitions } from "../../src/tools/index.js";

// The Claude and ChatGPT directories check these on every advertised tool.
describe("tool annotations", () => {
  it.each(toolDefinitions.map((t) => [t.name, t] as const))("%s has a title and every hint", (name, tool) => {
    expect(name.length).toBeLessThanOrEqual(64);
    expect(tool.title).toMatch(/\S/);
    expect(tool.annotations.title).toBe(tool.title);
    expect(typeof tool.annotations.readOnlyHint).toBe("boolean");
    expect(typeof tool.annotations.destructiveHint).toBe("boolean");
    expect(typeof tool.annotations.openWorldHint).toBe("boolean");
    expect(tool.annotations.readOnlyHint && tool.annotations.destructiveHint).toBe(false);
  });

  it("gives every tool a different title", () => {
    const titles = toolDefinitions.map((t) => t.title);
    expect(titles.filter((t, i) => titles.indexOf(t) !== i)).toEqual([]);
  });

  it("marks tools that delete as destructive", () => {
    const wrong = toolDefinitions.filter((t) => t.name.startsWith("nestr_delete_") && !t.annotations.destructiveHint);
    expect(wrong.map((t) => t.name)).toEqual([]);
  });
});
