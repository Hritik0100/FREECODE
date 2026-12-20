import postgres from "postgres";
import { config } from "../config";
import { EMBEDDING_DIM } from "../config";

export type Sql = postgres.Sql<any>;

export const sql: Sql = postgres(config.dbUrl, {
  max: 10,
  idle_timeout: 20,
  onnotice: () => {},
});

export type KnowledgeBase = {
  id: number;
  name: string;
  root_path: string;
  configuration: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
};

export type DocumentRow = {
  id: number;
  knowledge_base_id: number;
  file_path: string;
  file_name: string;
  file_type: string;
  file_hash: string;
  file_size: number;
  indexing_status: string;
  metadata: Record<string, unknown>;
  indexed_at: Date | null;
};

export type SessionRow = {
  id: number;
  knowledge_base_id: number;
  title: string;
  created_at: Date;
  updated_at: Date;
};

export type MessageRow = {
  id: number;
  session_id: number;
  role: string;
  content: string;
  metadata: Record<string, unknown>;
  created_at: Date;
};

export async function migrate(): Promise<void> {
  await sql`CREATE EXTENSION IF NOT EXISTS vector`;
  await sql.file(new URL("./schema.sql", import.meta.url));
}

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 2 });
}

export { EMBEDDING_DIM };
