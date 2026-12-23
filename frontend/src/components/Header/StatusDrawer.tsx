import React, { useState } from "react";
import styles from "./StatusDrawer.module.css";

export interface BotNodeStatus {
  id: string;
  name: string;
  model: string;
  online: boolean;
  warm?: boolean | null;
  status?: "ready" | "cold" | "offline";
}

export interface BackgroundTaskItem {
  id: string;
  type: string;
  label?: string;
  status: string;
  progress?: string;
  summary?: string;
  startedAt: number;
  durationMs?: number;
}

export interface ScheduledTaskItem {
  id: string;
  description: string;
  action?: string;
  repeat?: string | null;
  scheduledAt?: number | null;
}

export interface BotStatusData {
  ok: boolean;
  state: "online" | "working" | "degraded";
  busy: boolean;
  inFlightCount: number;
  uptimeSeconds: number;
  discordOnline: boolean;
  nodes: BotNodeStatus[];
  voice: { tts: string; stt: string };
  activeTasks: BackgroundTaskItem[];
  recentTasks: BackgroundTaskItem[];
  scheduledTasks: ScheduledTaskItem[];
}

interface StatusDrawerProps {
  status: BotStatusData | null;
  loading: boolean;
  onRefresh: () => void;
  onClose: () => void;
}

function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatNextRun(ts?: number | null): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit"
    });
  } catch {
    return "—";
  }
}

export const StatusDrawer: React.FC<StatusDrawerProps> = ({ status, loading, onRefresh, onClose }) => {
  const [warmingId, setWarmingId] = useState<string | null>(null);

  const handleWarmup = async (nodeId: string) => {
    setWarmingId(nodeId);
    try {
      await fetch("/api/chat/warmup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ nodeId })
      });
      onRefresh();
    } catch {
      // ignore network error; refresh will reflect real status
    } finally {
      setWarmingId(null);
    }
  };

  return (
    <div className={styles.drawer} role="region" aria-label="Skynet Live Status">
      <div className={styles.drawerInner}>
        <div className={styles.drawerHeader}>
          <div className={styles.drawerTitleRow}>
            <span className={styles.drawerTitle}>Skynet Live Status</span>
            {status && (
              <span className={styles.metaText}>
                Uptime {formatUptime(status.uptimeSeconds)} · Discord {status.discordOnline ? "Online" : "Offline"}
              </span>
            )}
          </div>
          <div className={styles.drawerActions}>
            <button type="button" className={styles.smallBtn} onClick={onRefresh} disabled={loading}>
              {loading ? "Refreshing..." : "Refresh"}
            </button>
            <button type="button" className={styles.smallBtn} onClick={onClose} aria-label="Close status panel">
              ×
            </button>
          </div>
        </div>

        {!status ? (
          <p className={styles.emptyText}>Loading status...</p>
        ) : (
          <div className={styles.grid}>
            <section className={styles.card}>
              <h3 className={styles.sectionTitle}>Homelab Nodes</h3>
              <ul className={styles.list}>
                {status.nodes.map((node) => {
                  const nodeState = node.status || (node.online ? "ready" : "offline");
                  const dotClass =
                    nodeState === "ready"
                      ? styles.dotGreen
                      : nodeState === "cold"
                        ? styles.dotAmber
                        : styles.dotRed;
                  const isWarming = warmingId === node.id;
                  return (
                    <li key={node.id} className={styles.nodeRow}>
                      <span className={styles.nodeName}>
                        <span className={styles.dot + " " + dotClass} title={nodeState} />
                        {node.name}
                      </span>
                      <span className={styles.nodeRight}>
                        {nodeState === "cold" && (
                          <button
                            type="button"
                            className={styles.warmBtn}
                            onClick={() => handleWarmup(node.id)}
                            disabled={isWarming}
                            title="Load model into VRAM now"
                          >
                            {isWarming ? "Warming..." : "Cold · Warm"}
                          </button>
                        )}
                        <span className={styles.nodeModel}>{node.model}</span>
                      </span>
                    </li>
                  );
                })}
              </ul>
              <div className={styles.voiceRow}>
                <span>Voice: {status.voice.tts}</span>
                <span>STT: {status.voice.stt}</span>
              </div>
            </section>

            <section className={styles.card}>
              <h3 className={styles.sectionTitle}>
                Active Work ({status.inFlightCount} in-flight)
              </h3>
              {status.activeTasks.length === 0 && !status.busy ? (
                <p className={styles.emptyText}>Idle — ready for requests.</p>
              ) : (
                <ul className={styles.list}>
                  {status.activeTasks.map((t) => (
                    <li key={t.id} className={styles.taskRow}>
                      <div className={styles.taskTop}>
                        <span className={styles.dot + " " + styles.dotBlue} />
                        <strong>{t.label || t.type}</strong>
                      </div>
                      {t.progress && <span className={styles.taskSub}>{t.progress}</span>}
                    </li>
                  ))}
                  {status.activeTasks.length === 0 && status.busy && (
                    <li className={styles.taskRow}>
                      <div className={styles.taskTop}>
                        <span className={styles.dot + " " + styles.dotBlue} />
                        <strong>Active chat turn in progress</strong>
                      </div>
                    </li>
                  )}
                </ul>
              )}

              {status.recentTasks.length > 0 && (
                <>
                  <h4 className={styles.subHeading}>Recent Background Jobs</h4>
                  <ul className={styles.list}>
                    {status.recentTasks.slice(0, 3).map((t) => (
                      <li key={t.id} className={styles.taskRow}>
                        <div className={styles.taskTop}>
                          <span className={styles.dot + " " + (t.status === "done" ? styles.dotGreen : styles.dotRed)} />
                          <span>{t.label || t.type}</span>
                          {typeof t.durationMs === "number" && (
                            <span className={styles.dim}>({Math.round(t.durationMs / 1000)}s)</span>
                          )}
                        </div>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </section>

            {status.scheduledTasks.length > 0 && (
              <section className={styles.card}>
                <h3 className={styles.sectionTitle}>Upcoming Scheduled Tasks</h3>
                <ul className={styles.list}>
                  {status.scheduledTasks.map((t) => (
                    <li key={t.id} className={styles.taskRow}>
                      <div className={styles.taskTop}>
                        <span>{t.description}</span>
                      </div>
                      <span className={styles.taskSub}>
                        Next: {formatNextRun(t.scheduledAt)}{t.repeat ? ` · ${t.repeat}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
