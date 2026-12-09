(base) Cappie@iOSKali iPayrata % PGPASSWORD="PayrataTest123" PGSSLMODE=require pg_prove \
  --host "aws-1-eu-west-1.pooler.supabase.com" \
  --port 5432 \
  --username "postgres.eqvytwxrizylcgekojpc" \
  --dbname "postgres" \
  --ext .sql \
  supabase/tests/database/
supabase/tests/database/01_authorization.test.sql .. psql:supabase/tests/database/01_authorization.test.sql:18: NOTICE:  extension "pgtap" already exists, skipping
supabase/tests/database/01_authorization.test.sql .. ok     
supabase/tests/database/02_integrity.test.sql ...... psql:supabase/tests/database/02_integrity.test.sql:19: NOTICE:  extension "pgtap" already exists, skipping
supabase/tests/database/02_integrity.test.sql ...... ok     


All tests successful.
Files=2, Tests=43, 22 wallclock secs ( 0.04 usr  0.03 sys +  0.08 cusr  0.07 csys =  0.22 CPU)
Result: PASS