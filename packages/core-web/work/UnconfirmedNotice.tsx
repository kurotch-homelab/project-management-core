import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import { useSite } from "../shell/context";
import { duration } from "../src/duration";
import type { Unconfirmed } from "./contracts";

/** Shown above client rows that do not add up to all of the billable time. */
export function UnconfirmedNotice({ unconfirmed, month }: { unconfirmed: Unconfirmed; month: string }) {
  const { projects, seconds, withoutProjectSeconds } = unconfirmed;
  const href = useSite().href("projects");
  return <Box margin={{ bottom: "m" }}><Alert type="warning" header="取引先別の時間は一部だけです"
    action={projects > 0 && href && <Button href={href}>案件の所属を確認</Button>}>
    {projects > 0 && <div>{seconds === null
      ? `${month}に取引先が決まっていない日のある案件が ${projects} 件あります。その日に作業があれば、その時間は下の取引先別に入っていません。`
      : `所属が未確定の案件が ${projects} 件あります（${duration(seconds)} 分が取引先別に入っていません）。`}</div>}
    {withoutProjectSeconds > 0 && <div>案件のない時間記録が {duration(withoutProjectSeconds)} 分あります。時間記録に案件を設定すると取引先別に入ります。</div>}
  </Alert></Box>;
}
