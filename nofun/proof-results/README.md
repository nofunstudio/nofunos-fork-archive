# Spare-port proof, 2026-12-06 (Mountain)

Port 3899, own base dir, APFS clone of the live state, no provider turns, live server untouched. Produced by `nofun/proof.sh`.

| run                                                                   | first healthy | health idle median / p95 | health under CLI load median | trace bytes per 120 s | spans per 120 s |
| --------------------------------------------------------------------- | ------------- | ------------------------ | ---------------------------- | --------------------- | --------------- |
| stock (tag 5111)                                                      | 10.96 s       | 8 / 93 ms                | 2 ms                         | 20,026,882            | 34,541          |
| new, default env                                                      | 8.88 s        | 5 / 108 ms               | 1 ms                         | 9,639,691             | 19,304          |
| new + `T3CODE_TRACE_MIN_LEVEL=Warn T3CODE_TRACE_TIMING_ENABLED=false` | 30.46 s*      | 20 / 82 ms               | 6 ms                         | 0                     | 0               |

*The quiet run started while the Mac's 1-minute load average was 63 (other lanes building), so its start time is not comparable. It is not a regression measurement; rerun on a quiet Mac if the number matters.

Thread list: 350 threads, identical hash in all three runs. Three opened threads: the content matches; only the `/thread/link` field differs because it embeds each run's base dir.
`ps` spawn count was not measured live (no real provider turns); the unit test shows 20 trackers over 120 s issue at most 61 scans, against 2,400 per-tracker scans before.
The shutdown line in `server.err` (SIGTERM, uptime, rss, load) is the new watchdog logging the reason before exit.
