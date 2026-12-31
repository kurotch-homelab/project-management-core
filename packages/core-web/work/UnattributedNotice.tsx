import { useEffect, useState } from "react";
import Alert from "@cloudscape-design/components/alert";
import Box from "@cloudscape-design/components/box";
import Button from "@cloudscape-design/components/button";
import SpaceBetween from "@cloudscape-design/components/space-between";
import { useSite } from "../shell/context";
import { duration } from "../src/duration";
import type { Unattributed, WorkSource } from "./contracts";

/** Shown above client rows that do not add up to all of the billable time, or that cannot be checked. */
export function UnattributedNotice({ time, month, source }: { time: Unattributed | undefined; month: string; source: WorkSource }) {
  const site = useSite();
  // The cause is read only when there is something to explain. Without it the notice leads to the projects.
  const [early, setEarly] = useState(0);
  const inProjects = time?.projects ?? 0;
  useEffect(() => {
    let current = true;
    setEarly(0);
    if (inProjects) source.projectsBeforeFirstPeriod?.(month).then(count => { if (current) setEarly(count); }, () => {});
    return () => { current = false; };
  }, [source, month, inProjects]);
  if (!time) return null;
  if (time.status === "unavailable") return <Box margin={{ bottom: "m" }}><Alert type="warning">
    取引先別に入っていない時間があるか確認できません。
  </Alert></Box>;
  const { projects, projectSeconds, withoutProjectSeconds } = time;
  if (projectSeconds + withoutProjectSeconds === 0) return null;
  const check = projects > early ? site.href("projects") : null;
  const earlier = early > 0 ? site.href("projects", { bulk: "earlier" }) : null;
  return <Box margin={{ bottom: "m" }}><Alert type="warning" header="取引先別の時間は一部だけです"
    action={(check || earlier) && <SpaceBetween direction="horizontal" size="xs">
      {earlier && <Button href={earlier}>適用日をまとめて早める</Button>}
      {check && <Button href={check}>案件の所属を確認</Button>}
    </SpaceBetween>}>
    {projects > 0 && <div>所属が未確定の時間が {duration(projectSeconds)} あります（案件 {projects} 件）。</div>}
    {early > 0 && <div>{early === projects ? "確定した所属の適用日" : `うち ${early} 件は、確定した所属の適用日`}より前の記録があります。適用日を早めると取引先別に入ります。</div>}
    {withoutProjectSeconds > 0 && <div>案件のない時間記録が {duration(withoutProjectSeconds)} あります。時間記録に案件を設定すると取引先別に入ります。</div>}
  </Alert></Box>;
}
