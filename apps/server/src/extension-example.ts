import type { ExtensionHost, ReadMonth } from "@project-management/extension-api";
import { example } from "./examples/monthly-extension.js";

const months = [
  { clientId: "a", month: "2025-12", actualSeconds: 100800, maximumSeconds: 216000 },
  { clientId: "b", month: "2025-12", actualSeconds: 57600, maximumSeconds: 72000 },
  { clientId: "a", month: "2025-11", actualSeconds: 0, maximumSeconds: null },
];

export async function runExtensionExample(host: ExtensionHost) {
  const target = { clientId: "a", month: "2025-12" };
  const read: ReadMonth = scope => months.find(row => row.clientId === scope.clientId && row.month === scope.month);
  host.register(example, [{ ...target, fields: ["actualSeconds"] }]);
  for (const surface of ["screen", "api", "job"] as const) {
    console.log(surface, await host.invoke(example.id, surface, target, read));
  }
}
