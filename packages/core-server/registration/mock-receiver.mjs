import { RegistrationRefused } from "@project-management/core-server";

// Both ends of this adapter belong to the test fixture.
export function mockReceiver(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid fixture port");
  return { async register(input) {
    const response = await fetch("http://127.0.0.1:" + port, { method: "POST", redirect: "error",
      body: JSON.stringify(input), signal: AbortSignal.timeout(3_000) });
    if (response.status === 422) throw new RegistrationRefused();
    return response.json();
  } };
}
