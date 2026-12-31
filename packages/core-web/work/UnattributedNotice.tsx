import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import { useSite } from "../shell/context";
import { duration } from "../src/duration";
import type { Unattributed } from "./contracts";

/** Shown above client rows that do not add up to all of the billable time, or that cannot be checked. */
export function UnattributedNotice({ time }: { time: Unattributed | undefined }) {
  const href = useSite().href("projects");
  if (!time) return null;
  if (time.status === "unavailable") return <Box margin={{ bottom: "m" }}><Alert type="warning">
    取引先別に入っていない時間があるか確認できません。
  </Alert></Box>;
  const { projects, projectSeconds, withoutProjectSeconds } = time;
  if (projectSeconds + withoutProjectSeconds === 0) return null;
  return <Box margin={{ bottom: "m" }}><Alert type="warning" header="取引先別の時間は一部だけです"
    action={projects > 0 && href && <Button href={href}>案件の所属を確認</Button>}>
    {projects > 0 && <div>所属が未確定の時間が {duration(projectSeconds)} 分あります（案件 {projects} 件）。</div>}
    {withoutProjectSeconds > 0 && <div>案件のない時間記録が {duration(withoutProjectSeconds)} 分あります。時間記録に案件を設定すると取引先別に入ります。</div>}
  </Alert></Box>;
}
