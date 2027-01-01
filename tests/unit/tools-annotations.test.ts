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

  // Claude asks for confirmation before every destructive tool. Marked: tools that delete, remove or
  // revoke, and updates that change who has access or how things are run. Not marked: tools that only
  // add, and everyday edits, because asking each time would make Claude tiring to use.
  it("marks exactly these tools as destructive", () => {
    const marked = toolDefinitions.filter((t) => t.annotations.destructiveHint).map((t) => t.name).sort();
    expect(marked).toEqual([
      "nestr_bind_connector",
      "nestr_cancel_scheduled_change",
      "nestr_delete_comment",
      "nestr_delete_file",
      "nestr_delete_label",
      "nestr_delete_nest",
      "nestr_delete_series",
      "nestr_delete_series_point",
      "nestr_delete_tension",
      "nestr_delete_tension_part_child",
      "nestr_remove_allocation",
      "nestr_remove_connection",
      "nestr_remove_connector",
      "nestr_remove_graph_link",
      "nestr_remove_label",
      "nestr_remove_tension_part",
      "nestr_remove_user_label",
      "nestr_revoke_connection_credential",
      "nestr_send_email",
      "nestr_set_agent_mode",
      "nestr_set_availability",
      "nestr_skip_occurrence",
      "nestr_update_agent",
      "nestr_update_connector",
    ]);
  });

  it("marks every tool named after deleting, removing or revoking, bar the easily undone one", () => {
    const wrong = toolDefinitions
      .filter((t) => /^nestr_(delete|remove|revoke)_/.test(t.name) && !t.annotations.destructiveHint)
      .map((t) => t.name);
    expect(wrong).toEqual(["nestr_remove_from_daily_plan"]);
  });
});
