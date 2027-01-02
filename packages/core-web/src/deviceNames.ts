import type { Device } from "@project-management/core-server";

export const platforms = { windows: "Windows", macos: "macOS" } as const;

type Named = Pick<Device, "number" | "name" | "platform" | "registeredAt">;

/**
 * What the owner knows each device by: its name, or its kind and the day it was registered. Devices that would read
 * the same say more until they differ. The number only joins answers of the server and is never shown.
 */
export function deviceNames(devices: readonly Named[], timeZone: string) {
  const day = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "medium" });
  const minute = new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "medium", timeStyle: "short" });
  const described = ({ name, platform, registeredAt }: Named, format: Intl.DateTimeFormat) => {
    const kind = platform ? platforms[platform] : "種類不明の端末";
    const registered = registeredAt === null ? "登録日不明" : format.format(new Date(registeredAt)) + " 登録";
    return name === null ? `${kind}（${registered}）` : `${name}（${kind}、${registered}）`;
  };
  // From the shortest form to the longest. Each is used where no other device reads the same in it.
  const forms = [devices.map(device => device.name ?? described(device, day)), devices.map(device => described(device, day)), devices.map(device => described(device, minute))];
  const counts = forms.map(form => {
    const count = new Map<string, number>();
    for (const text of form) count.set(text, (count.get(text) ?? 0) + 1);
    return count;
  });
  return new Map(devices.map((device, index) => {
    const form = forms.findIndex((form, at) => counts[at].get(form[index]) === 1);
    return [device.number, forms[form < 0 ? 2 : form][index]];
  }));
}
