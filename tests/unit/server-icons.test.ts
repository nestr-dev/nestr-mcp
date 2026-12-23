import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../../src/server.js";
import { NestrClient } from "../../src/api/client.js";

describe("server icons", () => {
  it("announces square PNG logos that the web folder really serves", async () => {
    const server = createServer({ client: new NestrClient({ apiKey: "test" }) });
    const client = new Client({ name: "test", version: "1.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    const icons = client.getServerVersion()?.icons ?? [];
    await client.close();
    expect(icons.length).toBeGreaterThan(0);

    for (const icon of icons) {
      const url = new URL(icon.src);
      expect(url.origin).toBe("https://mcp.nestr.io");
      const png = readFileSync(join(process.cwd(), "web", url.pathname));
      expect(png.subarray(1, 4).toString()).toBe("PNG");
      expect(icon.mimeType).toBe("image/png");
      expect(icon.sizes).toEqual([`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`]);
      expect(png.readUInt32BE(16)).toBe(png.readUInt32BE(20));
    }
  });
});
