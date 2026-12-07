# Installing the No Fun T3 server build (row T3-CUT; NOT performed by T3-U2)

Build: `t3-0.1.12-nightly.20261122.5111-nofun.1-darwin-arm64`
Base: upstream tag `5111` (commit 024dba275d) plus the commits on `nofun/server-stall-fixes`.
Tarball sha256: `8c4b6dad0bf1f556c4b00720620fbba1c60868abd92c5b5ac2ef44168178976a`
Tarball: `~/.m5-builds/t3-nofun-server/release-cli/t3-0.1.12-nightly.20261122.5111-nofun.1-darwin-arm64.tar.gz`
(the build host is the M5; rebuild with `~/.m5-builds/t3-nofun-server/build.sh` under `nofun-heavy-build`).

## Migration compatibility

- M5 DB (`statev2.sqlite`) is at migration 120. This build ships fewer migrations than that and tolerates the extra applied ones, exactly like the stock 5111 binary it replaces. Nothing is applied.
- M1 DB is at migration 105. First start applies two additive migrations. Back it up first (step 3), because going back to the older M1 stock binary (tag 5051) after that is untested.
- Never use a newer upstream build (main is at migration 133): that migration path is one-way and destructive.

## Order: M1 first, then the M5. Soak the M1 for one hour before the M5.

Do each step on the Mac named. Pick a time with no lane mid-turn that you cannot lose; the restart drops every live session, and CATCHES threads on the same server reconnect like the rest.

1. Unpack beside the stock binary (does not touch the live one):
   - M5: `mkdir -p ~/Developer/pm-health/nightly-r4/nightly-download && tar -xzf <tarball> -C ~/Developer/pm-health/nightly-r4/nightly-download`
   - M1: `scp` the tarball from the M5, then `mkdir -p ~/Developer/t3-nightly-download && tar -xzf <tarball> -C ~/Developer/t3-nightly-download`
   - Binary path afterwards: `<dir>/t3-0.1.12-nightly.20261122.5111-nofun.1-darwin-arm64/t3`.
   - `<binary> --version` should print `t3 v0.1.12-nightly.20261122.5111-nofun.1`.
2. Verify the new binary reads the live state without the live server: stop nothing, run it on a spare port against an APFS clone: `nofun/proof.sh <label> <binary> <cloned-state-dir>` (see that script's header). Skip if the proof results in `nofun/proof-results/` are enough for you.
3. Back up (server stopped, see step 5): `cp -c ~/.t3-nightly/userdata/statev2.sqlite* ~/.t3-nightly-backup-pre-nofun-1/` (create the directory first).
4. Launcher change. The launcher is the zsh script the launchd job runs.
   - M5: `~/Developer/pm-health/nightly-r4/nightly-serve-m4.zsh`.
   - M1: `/Users/jamessimmons/Developer/pm-health/nightly-r4/nightly-serve-m1.zsh` is referenced by the plist but is missing on disk. Copy the M5 script, change the binary path and `HOME` assumptions (it uses `$HOME`), and keep the same clean-env block.
   - In the script, before the `exec`, add the two trace variables (SERVER-PLAN Fix 1):
     ```
     export T3CODE_TRACE_MIN_LEVEL=Warn T3CODE_TRACE_TIMING_ENABLED=false
     ```
   - Change the `exec` path to the new binary. Keep the stock path as a comment on the line above for rollback.
5. Plist change: set `StandardOutPath` and `StandardErrorPath` in `~/Library/LaunchAgents/io.nofun.t3-nightly.r4.plist` to `~/.t3-nightly/userdata/logs/server-launchd.out.log` and `.err.log` (use absolute paths) instead of `/dev/null`. The watchdog now logs signal and stall reasons to stderr, and a SIGKILL leaves nothing else.
6. Restart that Mac's server only: `launchctl kickstart -k gui/$(id -u)/io.nofun.t3-nightly.r4` after a plist `bootout` / `bootstrap` if the plist changed.

## Verify afterwards (each Mac)

- `lsof -nP -iTCP:3873 -sTCP:LISTEN` shows the new pid; `ps -o comm= -p <pid>` shows the new path (never print the full command line).
- `curl -s -o /dev/null -w '%{time_total}\n' http://127.0.0.1:3873/health` answers under 1 s, also during a busy minute.
- Thread list count matches what it was before (note it first).
- `~/.t3-nightly/userdata/logs/server.trace.ndjson` grows far slower (proof: 20.0 MB to 9.6 MB per 120 s with default levels, about 0 with the two variables).
- `tail` of the new stderr log shows no `StallWatchdog` stall line during a normal hour. A stall line means the event loop was blocked for 5 s or more; keep the log.
- All desktop clients reconnect; none stay at "reconnecting" after one minute.

## Rollback (one command, per Mac)

Point the launcher back at the stock binary and restart:
`sed -i '' 's|t3-0.1.12-nightly.20261122.5111-nofun.1-darwin-arm64|t3-0.1.12-nightly.20261122.5111-darwin-arm64|' <launcher> && launchctl kickstart -k gui/$(id -u)/io.nofun.t3-nightly.r4`
(M1 stock: `/Users/jamessimmons/Developer/t3-nightly-download/t3-0.1.12-nightly.20261121.5051-darwin-arm64/t3`; edit the path by hand there.) On M1 restore the step 3 backup only if the stock 5051 binary refuses the migrated DB.

## Not in this build (follow-ups)

- Max-concurrent-running-turns cap: touches turn admission and queueing semantics; not small or safe enough without product decisions.
- CLI child-output spool: unmeasured, left out.
- The `ps` scan reduction is proven by unit tests (20 trackers, 120 s, at most 61 scans) and not by a live `ps` count, since no real provider turns ran.

## What an archive view would need (five lines)

1. The snapshot already carries `archivedThreads` (archiving does not stop a run), so no new data model is needed.
2. A paged archived-threads read so the main thread list and snapshot stay small.
3. Archive and unarchive commands that never delete events.
4. Archived threads excluded from startup recovery, status wakes and the process-table trackers unless they are still running.
5. A sidebar entry with a count, plus search that can include archived threads.
