import { createMonthlyContractStore } from "@project-management/core-server/contracts";
import { createProjectHistoryStore } from "@project-management/core-server/projects";
import { Pool } from "pg";

// Both public factories accept node-postgres pools without opening a database connection.
const contracts = createMonthlyContractStore(new Pool());
const projects = createProjectHistoryStore(new Pool());
await contracts.close();
await projects.close();
