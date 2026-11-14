/** The established PostgreSQL CI lane uses isolated migrated schemas and synthetic inputs. */
if (!process.env.TEST_DATABASE_URL)
  throw Error('TEST_DATABASE_URL must explicitly select the isolated synthetic PostgreSQL service');
await import('../unit/selected-import-postgres.test.mjs');
await import('../unit/linear-resource-handoff.test.mjs');
