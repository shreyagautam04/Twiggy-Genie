import { config } from "./config.js";
import { getDb } from "./db/db.js";
import { startSimulator } from "./core/orders.js";
import { createApp } from "./http/app.js";

getDb(); // opens + seeds on first run
startSimulator();
const app = createApp();
app.listen(config.port, () => {
  console.log(`Twiggy Genie listening on :${config.port}  (MCP at /mcp, web app at /)`);
  if (!config.llm.apiKey) console.warn("LLM_API_KEY not set: the REST API and MCP server work, but Genie chat needs an LLM key.");
});
