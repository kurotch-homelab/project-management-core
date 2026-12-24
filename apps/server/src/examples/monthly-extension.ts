import { EXTENSION_API_VERSION, type ExtensionV1 } from "@project-management/extension-api";

export const example: ExtensionV1 = {
  id: "monthly-example",
  apiVersion: EXTENSION_API_VERSION,
  handlers: {
    screen: ({ data }) => typeof data.actualSeconds === "number" ? `実績 ${data.actualSeconds} 秒` : "実績を取得できません",
    api: ({ data }) => JSON.stringify({ actualSeconds: data.actualSeconds }),
    job: ({ clientId, month }) => `${clientId} ${month} の確認完了`,
  },
};
