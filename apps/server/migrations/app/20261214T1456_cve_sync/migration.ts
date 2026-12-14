#!/usr/bin/env -S node
import type { Contract as End } from '../../snapshots/6d7c725fbcd0a245c70bb5069e33dc14dbfdd0fc8035d55ff137c65296d9e71d/contract';
import endContract from '../../snapshots/6d7c725fbcd0a245c70bb5069e33dc14dbfdd0fc8035d55ff137c65296d9e71d/contract.json' with { type: 'json' };
import type { Contract as Start } from '../../snapshots/e0f0a489ae7a5f81e8ab918af37169ab7ac4894442059bbc54947f27d6c638fa/contract';
import startContract from '../../snapshots/e0f0a489ae7a5f81e8ab918af37169ab7ac4894442059bbc54947f27d6c638fa/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'RepositoryLink',
        column: col('cveAttemptedAt', 'timestamptz', {
          codecRef: { codecId: 'pg/timestamptz-string@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'RepositoryLink',
        column: col('cveLockedUntil', 'timestamptz', {
          codecRef: { codecId: 'pg/timestamptz-string@1' },
        }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'RepositoryLink',
        column: col('cveSnapshot', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'RepositoryLink',
        column: col('cveSyncError', 'text', { codecRef: { codecId: 'pg/text@1' } }),
      }),
      this.addColumn({
        schema: 'public',
        table: 'RepositoryLink',
        column: col('cveSyncedAt', 'timestamptz', {
          codecRef: { codecId: 'pg/timestamptz-string@1' },
        }),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
