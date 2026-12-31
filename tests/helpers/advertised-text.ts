import { toolDefinitions, withLocalFileTools } from "../../src/tools/index.js";

/** Every description a client is sent, keyed by where it sits: the tool itself and each parameter, nested ones too. */
export function advertisedText(): Array<[where: string, text: string]> {
  const found: Array<[string, string]> = [];
  const walk = (where: string, schema: unknown) => {
    if (Array.isArray(schema)) {
      schema.forEach((entry, i) => walk(`${where}[${i}]`, entry));
      return;
    }
    if (!schema || typeof schema !== "object") return;
    for (const [key, value] of Object.entries(schema)) {
      if (key === "description" && typeof value === "string") found.push([where, value]);
      else walk(key === "properties" ? where : `${where}.${key}`, value);
    }
  };
  for (const tool of withLocalFileTools(toolDefinitions)) {
    found.push([tool.name, tool.description]);
    walk(tool.name, tool.inputSchema);
  }
  return found;
}
