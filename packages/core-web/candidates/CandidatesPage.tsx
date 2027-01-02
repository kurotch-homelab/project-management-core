import { useState } from "react";
import Container from "@cloudscape-design/components/container";
import ContentLayout from "@cloudscape-design/components/content-layout";
import Header from "@cloudscape-design/components/header";
import SegmentedControl from "@cloudscape-design/components/segmented-control";
import { periods, type Period } from "../home/summary";
import { Steady } from "../shell/Steady";
import { CandidateList, CandidateStatus, type CandidateReport } from "./Candidates";
import { PendingRegistrations, RegistrationCheck, useRegistration, type Names } from "./Registration";
import "../home/home.css";

function requestedPeriod(): Period {
  const period = new URLSearchParams(location.search).get("period");
  return period !== null && Object.hasOwn(periods, period) ? period as Period : "today";
}

export function CandidatesPage({ report, timeZone, names, retry }: {
  report: CandidateReport | null; timeZone: string; names: Names; retry: () => void;
}) {
  const [period, setPeriod] = useState(requestedPeriod);
  const status = useRegistration(report);
  function select(next: Period) {
    setPeriod(next);
    const url = new URL(location.href);
    url.searchParams.set("period", next);
    history.replaceState(history.state, "", url);
  }
  return <div className="home-dashboard"><ContentLayout header={<Header variant="h1"
    description="端末の作業記録のうち、時間記録に登録していない区間です。">未登録時間</Header>}>
    <div className="home-stack">
      {report?.status === "available" && <Container header={<Header variant="h2" actions={
        <SegmentedControl label="対象期間" selectedId={period} onChange={({ detail }) => select(detail.selectedId as Period)}
          options={Object.entries(periods).map(([id, text]) => ({ id, text }))} />}>{periods[period]}の未登録候補</Header>}>
        <RegistrationCheck report={report} status={status} />
        <Steady id="pending"><PendingRegistrations status={status} timeZone={timeZone} names={names} /></Steady>
        <Steady id={"candidates-" + period}><CandidateList key={period} period={period} report={report} status={status} names={names} retry={retry} /></Steady>
      </Container>}
      <Container><CandidateStatus report={report} retry={retry} /></Container>
    </div>
  </ContentLayout></div>;
}
