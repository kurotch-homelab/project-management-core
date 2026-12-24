import { mock } from "node:test";

// Pin only Date. Socket deadlines, browser input and database operations use real timers.
mock.timers.enable({ apis: ["Date"], now: Date.UTC(2025, 11, 24, 12) });
