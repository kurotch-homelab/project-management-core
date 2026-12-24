import { clientId, organization } from "./owner-fixture.ts";

export const secondClient = "00000000-0000-4000-8000-000000000008";
export const month = "2025-12";

export function exampleExtensions() {
  const reads = [];
  const calls = [];
  function handler(surface) {
    return context => {
      calls.push({ surface, ...context });
      return "実績 " + context.data.actualSeconds + " 秒";
    };
  }
  const installed = ["月別実績", "作業報告"].map((name, i) => ({
    name,
    extension: { id: i ? "report-example" : "monthly-example", apiVersion: 1,
      handlers: { screen: handler("screen"), api: handler("api"), job: handler("job") } },
    grants: scope => scope.organizationId === organization
      ? [clientId, secondClient].map(clientId => ({ clientId, month, fields: ["actualSeconds"] })) : [],
  }));
  const config = { installed, readMonth(scope, target, fields) {
    reads.push({ scope, target, fields });
    return { ...target, actualSeconds: target.clientId === clientId ? 60 : 120, maximumSeconds: 600 };
  } };
  return { config, reads, calls };
}
