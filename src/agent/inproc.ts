import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { User } from "../core/users.js";
import { buildMcpServer } from "../mcp/server.js";

/** An MCP client wired to a fresh Twiggy MCP server for `user` (same tools the remote /mcp endpoint serves). */
export async function connectInProcess(user: User) {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const server = buildMcpServer(user);
  const client = new Client({ name: "genie", version: "1.0.0" });
  await server.connect(serverT);
  await client.connect(clientT);
  return {
    client,
    async close() {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    },
  };
}
