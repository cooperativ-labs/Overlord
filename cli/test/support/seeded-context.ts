import { createServiceContext, type ServiceContext } from '@overlord/core/service/context';
import { createSqliteClient, type DatabaseClient, openInMemoryDatabase } from '@overlord/database';

// test-helpers.ts is excluded from the @overlord/core build (tsconfig.build.json), so
// `@overlord/core/service/test-helpers` never resolves; import the source directly.
import { seedServiceOperator } from '../../../packages/core/service/test-helpers.ts';

/**
 * In-memory SQLite + operator seed for CLI unit tests. Fresh migrations no longer
 * insert an implicit workspace, so callers must seed before createServiceContext.
 */
export async function createSeededCliContext({
  source = 'cli'
}: {
  source?: ServiceContext['source'];
} = {}): Promise<{ db: DatabaseClient; ctx: ServiceContext }> {
  const db = createSqliteClient(openInMemoryDatabase());
  await seedServiceOperator({ db });
  const ctx = await createServiceContext({ db, source });
  return { db, ctx };
}
