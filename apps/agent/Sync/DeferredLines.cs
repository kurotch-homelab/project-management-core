namespace ProjectManagement.Agent.Sync;

// The main cursor stops at the first unresolved workspace. Completed ranges beyond it
// can be skipped on retry, including their inherited workspace and session context.
internal sealed class DeferredLines(DeviceProfile profile, string file)
{
    internal sealed record Range(long Start, long End, string Place, string Session);
    internal sealed record Row(long End, ReadOnlyMemory<byte> Bytes, Range? Skip);
    readonly List<Range> completed = [];
    public void Complete(long start, long end, string place, string session)
    {
        if (completed.Count > 0 && completed[^1].End == start) completed[^1] = completed[^1] with { End = end, Place = place, Session = session };
        else completed.Add(new(start, end, place, session));
    }
    public IEnumerable<Row> Read(Stream input, CancellationToken token)
    {
        var saved = profile.Rows("SELECT start,end,place,session,stamp FROM resolved_ranges WHERE file=$p0", file).ToDictionary(r => long.Parse(r[0]));
        long position = input.Position;
        while (position < input.Length)
        {
            if (saved.TryGetValue(position, out var r))
            {
                long end = long.Parse(r[1]);
                if (end <= input.Length && ActivityCollector.Stamp(input, end) == r[4])
                { yield return new(end, default, new(position, end, r[2], r[3])); position = end; continue; }
            }
            input.Position = position; bool jump = false;
            foreach (var line in ActivityCollector.Lines(input, token))
            {
                yield return new(line.End, line.Bytes, null); position = line.End;
                if (saved.ContainsKey(position)) { jump = true; break; }
            }
            if (!jump) yield break;
        }
    }
    public void Save(Stream input, long confirmed)
    {
        profile.Run("DELETE FROM resolved_ranges WHERE file=$p0 AND start<$p1", file, confirmed);
        foreach (var range in completed)
        {
            profile.Run("DELETE FROM resolved_ranges WHERE file=$p0 AND start>=$p1 AND start<$p2", file, range.Start, range.End);
            profile.Run("INSERT INTO resolved_ranges VALUES($p0,$p1,$p2,$p3,$p4,$p5)", file, range.Start, range.End, range.Place, range.Session, ActivityCollector.Stamp(input, range.End));
        }
    }
}
