import path from "node:path";
import { hostname } from "node:os";
import { randomUUID } from "node:crypto";
import { type Config, validateCredentials, pollingIntervalMs, notifiedLiveIntervalMs } from "./config.js";
import { probeRoom } from "./bilibili.js";
import { Store } from "./store.js";
import { Feishu, formatNotice } from "./feishu.js";
import { Official } from "./official.js";
import { inWindow, backoff } from "./schedule.js";
import { RemoteError } from "./http.js";
import { acquire, log } from "./runtime.js";
import { redactText } from "./redact.js";
import { HEARTBEAT_MS, StatusWriter, QueueSchedule, WakeSignal } from "./worker-control.js";
export async function runService(root: string, c: Config) {
  validateCredentials(c);
  const release = await acquire(root);
  let store: Store | undefined;
  let running = true;
  const wake = new WakeSignal();
  const stop = (signal: NodeJS.Signals) => {
    if (!running) return;
    running = false;
    wake.signal();
    log("shutdown", { signal });
  };
  const onTerm = () => stop("SIGTERM");
  const onInt = () => stop("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  let official: Official | undefined;
  const intervalMs = pollingIntervalMs(c.detector.polling);
  let currentIntervalMs = intervalMs;
  let currentRoomId: number | undefined;
  const status: any = {
    pid: process.pid,
    host: hostname(),
    instance: randomUUID(),
    running: true,
    mode: c.detector.mode,
    notification: c.notification.mode,
    polling_interval_seconds: intervalMs / 1000,
    effective_polling_interval_seconds: intervalMs / 1000,
    notified_live_interval_seconds: notifiedLiveIntervalMs(c.detector.polling) / 1000,
    polling_phase: c.detector.mode === "polling" ? "awaiting_start" : "official",
    adaptive_polling_version: 1,
    started_at: Date.now(),
    runtime_optimization_version: 1,
    resource_safety_version: 1,
    history_retention_days: c.maintenance.history_retention_days,
    heartbeat_interval_seconds: HEARTBEAT_MS / 1000,
    detector_state: "starting",
    last_observation_at: null,
  };
  let nextPoll = 0,
    failures = 0,
    wasInWindow = false,
    needsCatchup = true,
    nextOfficial = 0,
    officialFailures = 0;
  let pollFatal = false,
    officialFatal = false;
  let queue: QueueSchedule;
  const writer = new StatusWriter(path.join(root, "var/status.json"));
  const report = (force = false) => {
    status.next_poll_at = nextPoll || null;
    status.pending = queue?.counts;
    status.queue_refreshes = queue?.refreshes ?? 0;
    writer.report(status, force);
  };
  try {
    store = new Store(path.join(root, "var/state.sqlite"));
    const db = store;
    let nextCleanup = db.nextCleanupAt(c.maintenance.history_retention_days);
    queue = new QueueSchedule(db);
    queue.refresh();
    const notify = new Feishu(c);
    const updateCadence = () => {
      if (c.detector.mode !== "polling" || currentRoomId === undefined || !inWindow(c.schedule)) return false;
      status.polling_phase = db.pollingPhase(currentRoomId);
      const delay = status.polling_phase === "notified_live" ? notifiedLiveIntervalMs(c.detector.polling) : intervalMs;
      const changed = delay !== currentIntervalMs;
      currentIntervalMs = delay;
      status.effective_polling_interval_seconds = delay / 1000;
      return changed;
    };
    report();
    while (running) {
      const now = Date.now();
      const window = inWindow(c.schedule, new Date(now));
      status.in_window = window;
      if (!window) {
        if (official) {
          try {
            await official.stop();
            official = undefined;
          } catch (e) {
            status.detector_state = "session_cleanup_failed";
            status.last_error = redactText(
              e instanceof RemoteError ? e.message : "Official cleanup failed",
            );
            report();
            await wake.wait(HEARTBEAT_MS);
            continue;
          }
        }
        status.detector_state = "outside_window";
        status.polling_phase = "outside_window";
        wasInWindow = false;
        needsCatchup = true;
        nextPoll = 0;
      } else if (c.detector.mode === "polling") {
        if (!wasInWindow) {
          needsCatchup = true;
          nextPoll = 0;
          currentIntervalMs = intervalMs;
          status.polling_phase = "awaiting_start";
          status.effective_polling_interval_seconds = intervalMs / 1000;
        }
        wasInWindow = true;
        if (!pollFatal && now >= nextPoll) {
          try {
            const o = await probeRoom(
              c.subscription.room_id,
              c.detector.polling.timeout_seconds * 1000,
            );
            // A request completing after the configured boundary cannot create a notice.
            if (running && inWindow(c.schedule)) {
              const added = db.observe(
                o,
                needsCatchup,
                c.notification.pending_ttl_minutes,
              );
              queue.dirty ||= added;
              needsCatchup = false;
              status.last_observation_at = o.detectedAt;
              status.real_room_id = o.roomId;
              currentRoomId = o.roomId;
              updateCadence();
              status.live = o.live;
              if (added)
                log("notice_queued", {
                  room: o.roomId,
                  detected_at: o.detectedAt,
                });
            }
            failures = 0;
            status.detector_state = "healthy";
            delete status.last_error;
            nextPoll = Date.now() + currentIntervalMs;
          } catch (e) {
            failures++;
            pollFatal = e instanceof RemoteError && !e.retryable;
            status.detector_state = pollFatal ? "blocked" : "retrying";
            status.last_error = redactText(
              e instanceof RemoteError ? e.message : "Room probe failed",
            );
            nextPoll =
              Date.now() +
              backoff(failures, currentIntervalMs);
            log("detector_error", {
              code: status.last_error,
              retry_at: nextPoll,
            });
          }
        }
      } else {
        wasInWindow = true;
        if (
          official &&
          status.detector_state === "session_cleanup_failed" &&
          now >= nextOfficial
        ) {
          try {
            await official.stop();
            official = undefined;
            status.detector_state = officialFatal ? "blocked" : "retrying";
          } catch {
            nextOfficial = Date.now() + backoff(++officialFailures);
          }
        }
        if (!officialFatal && now >= nextOfficial) {
          try {
            if (!official) {
              // This snapshot resolves the short ID and reconciles missed state; events remain the primary detector.
              const snapshot = await probeRoom(
                c.subscription.room_id,
                c.detector.polling.timeout_seconds * 1000,
              );
              official = new Official(c, snapshot.roomId, (o) => {
                if (running && inWindow(c.schedule)) {
                  db.observe(o, false, c.notification.pending_ttl_minutes);
                  queue.dirty = true;
                  wake.signal();
                  status.last_observation_at = o.detectedAt;
                  status.live = o.live;
                }
              });
              official.onWake = () => wake.signal();
              await official.start();
              await official.waitReady();
              if (
                running &&
                inWindow(c.schedule) &&
                (status.last_observation_at ?? 0) <= snapshot.detectedAt
              ) {
                db.observe(snapshot, true, c.notification.pending_ttl_minutes);
                queue.dirty = true;
                status.real_room_id = snapshot.roomId;
                status.last_observation_at = snapshot.detectedAt;
                status.live = snapshot.live;
              }
            }
            await official.tick();
            status.detector_state = official.connected
              ? "healthy"
              : "connecting";
            if (official.connected) {
              officialFailures = 0;
              delete status.last_error;
            }
          } catch (e) {
            officialFailures++;
            officialFatal = e instanceof RemoteError && !e.retryable;
            status.last_error = redactText(
              e instanceof RemoteError
                ? e.message
                : "Official connection failed",
            );
            status.detector_state = officialFatal ? "blocked" : "retrying";
            if (official) {
              try {
                await official.stop();
                official = undefined;
              } catch {
                status.detector_state = "session_cleanup_failed";
              }
            }
            nextOfficial = Date.now() + backoff(officialFailures);
            log("detector_error", {
              code: status.last_error,
              retry_at: nextOfficial,
            });
          }
        }
      }
      if (Date.now() >= nextCleanup) {
        const removed = db.cleanupHistory(c.maintenance.history_retention_days);
        queue.dirty ||= removed > 0;
        nextCleanup = db.nextCleanupAt(c.maintenance.history_retention_days);
        if (removed) log("history_cleaned", { removed });
      }
      queue.refresh();
      const job = Date.now() >= queue.nextDue ? db.due() : undefined;
      if (Date.now() >= queue.nextDue) queue.dirty = true;
      if (job && running) {
        try {
          await notify.send(
            formatNotice(JSON.parse(job.payload), c.subscription.room_id),
            job.key,
          );
          db.sent(job.key);
          if (updateCadence() && window) nextPoll = Date.now() + currentIntervalMs;
          status.last_sent_at = Date.now();
          delete status.notification_error;
          log("notification_sent", { key: job.key });
        } catch (e) {
          const error =
            e instanceof RemoteError
              ? e
              : new RemoteError("Notification", "send_failed");
          db.failed(job, redactText(error.message), error.retryable);
          status.notification_error = redactText(error.message);
          log("notification_error", {
            key: job.key,
            code: error.message,
            retryable: error.retryable,
          });
        }
      }
      queue.refresh();
      report();
      const nowAfterWork = Date.now();
      const windowBoundary = (Math.floor(nowAfterWork / 60_000) + 1) * 60_000;
      const detectorDeadline = c.detector.mode === "polling"
        ? (window && !pollFatal ? nextPoll : Infinity)
        : (window && !officialFatal ? (official ? (status.detector_state === "session_cleanup_failed" ? nextOfficial : official.nextTickAt) : nextOfficial) : Infinity);
      const deadline = Math.min(writer.lastWrite + HEARTBEAT_MS, queue.nextCheck, queue.nextDue, nextCleanup, windowBoundary, detectorDeadline);
      if (running) await wake.wait(Math.max(1, deadline - nowAfterWork));
    }
  } finally {
    if (official) {
      try {
        await official.stop();
      } catch {
        log("official_cleanup_failed");
      }
    }
    status.running = false;
    status.detector_state = "stopped";
    report(true);
    store?.close();
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
    await release();
  }
}
