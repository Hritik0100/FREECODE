import { migrate, closeDb, sql } from "./index";

try {
  await migrate();
  console.log("migration complete");
} catch (err) {
  console.error("migration failed:", (err as Error).message);
  console.error("hint: run `docker compose up -d` first");
  process.exitCode = 1;
} finally {
  await closeDb();
  void sql;
}
