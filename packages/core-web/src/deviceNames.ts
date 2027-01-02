import type { Device } from "@project-management/core-server";

export const platforms = { windows: "Windows", macos: "macOS" } as const;

type Named = Pick<Device, "number" | "name" | "platform" | "registeredAt">;

/**
 * What the owner knows each device by: its name, or its kind and the day it was registered. Devices that would read
 * the same say more until they differ. The number only joins answers of the server and is never shown.
 */
export function deviceNames(devices: readonly Named[], timeZone: string) {
  const registered = (device: Named, timeStyle?: "short") => device.registeredAt === null ? "登録日不明"
    : new Intl.DateTimeFormat("ja-JP", { timeZone, dateStyle: "medium", timeStyle }).format(new Date(device.registeredAt)) + " 登録";
  const kind = ({ platform }: Named) => platform ? platforms[platform] : "種類不明の端末";
  const full = (device: Named, timeStyle?: "short") => device.name === null ? `${kind(device)}（${registered(device, timeStyle)}）`
    : `${device.name}（${kind(device)}、${registered(device, timeStyle)}）`;
  const forms = [(device: Named) => device.name ?? full(device), (device: Named) => full(device), (device: Named) => full(device, "short")];
  return new Map(devices.map(device => [device.number,
    (forms.find(form => devices.filter(other => form(other) === form(device)).length === 1) ?? forms[2])(device)]));
}
