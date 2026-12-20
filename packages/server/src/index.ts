import { migrateLegacyConfig } from "../../../bin/migrate.mjs";
import { migrate } from "./db";
import { startServer } from "./http/server";
import { initMcp } from "./agent/tools";

try {
  migrateLegacyConfig();
  await migrate();
  const server = startServer();
  console.log(`freecode API listening on http://localhost:${server.port} (WS + REST)`);
  initMcp().then(() => {
    console.log("[mcp] initialized");
  }).catch((err) => {
    console.error("[mcp] init failed:", (err as Error).message);
  });
} catch (err) {
  console.error("failed to start freecode server:", (err as Error).message);
  console.error("hint: run `docker compose up -d`, then `bun run migrate`");
  process.exit(1);
}
