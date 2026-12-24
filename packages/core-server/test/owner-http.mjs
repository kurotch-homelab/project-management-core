export function ownerHttp(origin) {
  let address = origin;
  let session = "";
  const cookie = (response, name) => response.headers.getSetCookie().find(h => h.startsWith(name + "="))?.split(";")[0];
  async function login() {
    const first = await fetch(address + "/auth/login", { method: "POST", redirect: "manual", headers: { Origin: origin } });
    const provider = await fetch(first.headers.get("location"), { redirect: "manual" });
    const redirect = new URL(provider.headers.get("location"));
    const callback = await fetch(address + redirect.pathname + redirect.search, {
      redirect: "manual", headers: { Cookie: cookie(first, "__Host-login") },
    });
    session = cookie(callback, "__Host-owner") ?? "";
  }
  async function request(path, method = "GET", value, headers = {}) {
    return fetch(address + path, { method, headers: { Cookie: session, Origin: origin, "Content-Type": "application/json", ...headers },
      body: value === undefined ? undefined : JSON.stringify(value) });
  }
  return { login, request, setAddress(value) { address = value; } };
}
