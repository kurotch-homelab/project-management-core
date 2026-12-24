import { CamelCasePlugin, Kysely, PostgresDialect, type ColumnType, type Selectable } from "kysely";
import type { Pool } from "pg";

export interface ContractScope {
  connectionId: string;
  organizationId: string;
  memberId: string;
}

interface ClientMonth {
  clientId: string;
  month: string;
}

export interface VersionedContract extends ClientMonth {
  minimumSeconds: number | null;
  maximumSeconds: number | null;
  version: number;
}

// node-postgres returns bigint as a string. The table constrains it to the JS safe range.
type SecondsColumn = ColumnType<string | null, number | null, number | null>;
interface ContractRow extends ContractScope, ClientMonth {
  minimumSeconds: SecondsColumn;
  maximumSeconds: SecondsColumn;
  version: ColumnType<string, number, number>;
}

export class ContractStoreError extends Error {
  readonly code: "invalidInput" | "versionConflict";

  constructor(code: ContractStoreError["code"]) {
    super(code);
    this.code = code;
  }
}

export function isContractMonth(month: unknown): month is string {
  return typeof month === "string" && /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month);
}

function contractKey(scope: ContractScope, { clientId, month }: ClientMonth) {
  const { connectionId, organizationId, memberId } = scope;
  if (![connectionId, organizationId, memberId, clientId].every(id => typeof id === "string" && id.length > 0 && !id.includes("\0"))
    || !isContractMonth(month)) {
    throw new ContractStoreError("invalidInput");
  }
  return { connectionId, organizationId, memberId, clientId, month };
}

const fields = ["clientId", "month", "minimumSeconds", "maximumSeconds", "version"] as const;

function toContract(row: Pick<Selectable<ContractRow>, typeof fields[number]>): VersionedContract {
  return {
    clientId: row.clientId,
    month: row.month,
    minimumSeconds: row.minimumSeconds === null ? null : Number(row.minimumSeconds),
    maximumSeconds: row.maximumSeconds === null ? null : Number(row.maximumSeconds),
    version: Number(row.version),
  };
}

function isNonNegativeInteger(value: number) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function createMonthlyContractStore(pool: Pool) {
  const db = new Kysely<{ monthlyContracts: ContractRow }>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  }).withSchema("public");

  return {
    async read(scope: ContractScope, clientMonth: ClientMonth): Promise<VersionedContract | null> {
      const key = contractKey(scope, clientMonth);
      const row = await db.selectFrom("monthlyContracts").select(fields)
        .where(eb => eb.and(key)).executeTakeFirst();
      return row ? toContract(row) : null;
    },

    async save(scope: ContractScope, contract: VersionedContract, checkAccess?: () => void): Promise<VersionedContract> {
      const key = contractKey(scope, contract);
      const { minimumSeconds, maximumSeconds, version } = contract;
      if (!isNonNegativeInteger(version) || version === Number.MAX_SAFE_INTEGER
        || (minimumSeconds !== null && !isNonNegativeInteger(minimumSeconds))
        || (maximumSeconds !== null && !isNonNegativeInteger(maximumSeconds))
        || (minimumSeconds !== null && maximumSeconds !== null && minimumSeconds > maximumSeconds)) {
        throw new ContractStoreError("invalidInput");
      }
      const limits = { minimumSeconds, maximumSeconds };
      return db.transaction().execute(async transaction => {
        checkAccess?.();
        const write = version === 0
          ? transaction.insertInto("monthlyContracts").values({ ...key, ...limits, version: 1 })
            .onConflict(conflict => conflict.doNothing()).returning(fields)
          : transaction.updateTable("monthlyContracts").set({ ...limits, version: version + 1 })
            .where(eb => eb.and(key)).where("version", "=", String(version)).returning(fields);
        const row = await write.executeTakeFirst();
        if (!row) throw new ContractStoreError("versionConflict");
        checkAccess?.();
        return toContract(row);
      });
    },

    close: () => db.destroy(),
  };
}
