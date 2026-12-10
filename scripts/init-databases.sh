#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker compose --env-file .env exec -T postgres sh -c 'exec psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres' <<'SQL'
SELECT 'CREATE DATABASE rag_embeddings' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'rag_embeddings')\gexec
SQL
