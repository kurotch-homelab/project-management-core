import { createMonthlyContractStore } from "@project-management/core-server/contracts";
import { createProjectHistoryStore } from "@project-management/core-server/projects";
import { deliverOwnerSummary } from "@project-management/core-server/mail";
import { createPool } from "@project-management/core-server/database";

// Both public factories accept node-postgres pools without opening a database connection.
const contracts = createMonthlyContractStore(createPool());
const projects = createProjectHistoryStore(createPool());
await contracts.close();
await projects.close();

if (typeof deliverOwnerSummary !== "function") throw new Error("Owner summary entry point unavailable");
