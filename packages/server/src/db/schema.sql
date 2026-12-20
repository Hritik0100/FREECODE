CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS knowledge_bases (
  id bigserial PRIMARY KEY,
  name text NOT NULL,
  root_path text NOT NULL UNIQUE,
  configuration jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS documents (
  id bigserial PRIMARY KEY,
  knowledge_base_id bigint NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  file_path text NOT NULL,
  file_name text NOT NULL,
  file_type text NOT NULL,
  file_hash text NOT NULL,
  file_size bigint NOT NULL DEFAULT 0,
  modification_time timestamptz,
  indexing_status text NOT NULL DEFAULT 'pending',
  metadata jsonb NOT NULL DEFAULT '{}',
  indexed_at timestamptz,
  UNIQUE (knowledge_base_id, file_path)
);

CREATE TABLE IF NOT EXISTS document_chunks (
  id bigserial PRIMARY KEY,
  document_id bigint NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  chunk_index int NOT NULL,
  content text NOT NULL,
  page_number int,
  section text,
  token_count int,
  embedding vector(384),
  metadata jsonb NOT NULL DEFAULT '{}',
  content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS document_chunks_fts_idx ON document_chunks USING gin (content_tsv);
CREATE INDEX IF NOT EXISTS document_chunks_embedding_idx ON document_chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);
CREATE INDEX IF NOT EXISTS documents_kb_idx ON documents (knowledge_base_id);

CREATE TABLE IF NOT EXISTS ingestion_jobs (
  id bigserial PRIMARY KEY,
  knowledge_base_id bigint NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'running',
  total_files int NOT NULL DEFAULT 0,
  processed_files int NOT NULL DEFAULT 0,
  failed_files int NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  error_details jsonb NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS sessions (
  id bigserial PRIMARY KEY,
  knowledge_base_id bigint NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'New session',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS messages (
  id bigserial PRIMARY KEY,
  session_id bigint NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role text NOT NULL,
  content text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS messages_session_idx ON messages (session_id, created_at);
