#!/usr/bin/env -S node
import type { Contract as Start } from '../../snapshots/d93343b8159508d56e72a07945f80e6a69d8c95e288f2e5e7a33b79abdaa9f50/contract';
import startContract from '../../snapshots/d93343b8159508d56e72a07945f80e6a69d8c95e288f2e5e7a33b79abdaa9f50/contract.json' with { type: 'json' };
import type { Contract as End } from '../../snapshots/e0f0a489ae7a5f81e8ab918af37169ab7ac4894442059bbc54947f27d6c638fa/contract';
import endContract from '../../snapshots/e0f0a489ae7a5f81e8ab918af37169ab7ac4894442059bbc54947f27d6c638fa/contract.json' with { type: 'json' };
import { Migration, MigrationCLI, col } from '@prisma/orm-postgres/migration';

export default class M extends Migration<Start, End> {
  override readonly startContractJson = startContract;
  override readonly endContractJson = endContract;

  override get operations() {
    return [
      this.addColumn({
        schema: 'public',
        table: 'MonitorCheck',
        column: col('actuator', 'jsonb', { codecRef: { codecId: 'pg/jsonb@1' } }),
      }),
    ];
  }
}

MigrationCLI.run(import.meta.url, M);
