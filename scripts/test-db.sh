#!/usr/bin/env bash
set -euo pipefail
: "${SUPABASE_DB_PASSWORD:?Set SUPABASE_DB_PASSWORD}"
: "${SUPABASE_POOLER_HOST:?Set SUPABASE_POOLER_HOST}"
: "${SUPABASE_PROJECT_REF:?Set SUPABASE_PROJECT_REF}"
PGPASSWORD="$SUPABASE_DB_PASSWORD" PGSSLMODE=require pg_prove \
  --host "$SUPABASE_POOLER_HOST" \
  --port 5432 \
  --username "postgres.${SUPABASE_PROJECT_REF}" \
  --dbname postgres \
  --ext .sql \
  supabase/tests/database/
