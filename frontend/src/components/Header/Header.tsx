import React, { useState, useEffect, useRef, useCallback } from "react";
import styles from "./Header.module.css";
import { StatusDrawer, type BotStatusData } from "./StatusDrawer";
import type { AuthUser, AuthProvider } from "../../types";

interface HeaderProps {
  user: AuthUser | null;
  providers: AuthProvider[];
  onLogout: () => void;
  isStreaming?: boolean;
  voiceEnabled?: boolean;
  onToggleVoice?: () => void;
  isSpeaking?: boolean;
  onStopSpeaking?: () => void;
  activeTab?: "chat" | "home";
  onSelectTab?: (tab: "chat" | "home") => void;
}

export const Header: React.FC<HeaderProps> = ({
  user,
  providers,
  onLogout,
  isStreaming,
  voiceEnabled = false,
  onToggleVoice,
  isSpeaking = false,
  onStopSpeaking,
  activeTab = "chat",
  onSelectTab
}) => {
  const [dmState, setDmState] = useState<{
    status: "idle" | "input" | "requesting" | "pending" | "denied" | "expired" | "error";
    challengeId?: string;
    code?: string;
    error?: string;
  }>({ status: "idle" });
  const [dmUsername, setDmUsername] = useState<string>(() => {
    try {
      return window.localStorage.getItem("skynet_dm_username") || "";
    } catch {
      return "";
    }
  });
  const pollRef = useRef<number | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const [botStatus, setBotStatus] = useState<BotStatusData | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);

  const fetchBotStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await fetch("/api/chat/status");
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok) setBotStatus(data);
      }
    } catch {
      // ignore transient errors
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchBotStatus();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") fetchBotStatus();
    }, 10000);
    return () => window.clearInterval(id);
  }, [fetchBotStatus, user]);

  const stopPolling = () => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  };

  useEffect(() => () => stopPolling(), []);

  const submitDmLogin = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const handle = dmUsername.trim();
    if (!handle) return;
    try {
      window.localStorage.setItem("skynet_dm_username", handle);
    } catch {
      // ignore storage errors
    }
    stopPolling();
    setDmState({ status: "requesting" });
    try {
      const res = await fetch("/api/chat/auth/discord-dm/request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: handle })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        setDmState({ status: "error", error: data.error || "Could not send Discord DM" });
        return;
      }
      const { challengeId, code } = data;
      setDmState({ status: "pending", challengeId, code });

      pollRef.current = window.setInterval(async () => {
        try {
          const stRes = await fetch(`/api/chat/auth/discord-dm/status/${encodeURIComponent(challengeId)}`);
          const stData = await stRes.json();
          if (stData.status === "approved") {
            stopPolling();
            const compRes = await fetch("/api/chat/auth/discord-dm/complete", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ challengeId })
            });
            if (compRes.ok) {
              window.location.reload();
            } else {
              setDmState({ status: "error", error: "Session creation failed" });
            }
          } else if (stData.status === "denied") {
            stopPolling();
            setDmState({ status: "denied" });
          } else if (stData.status === "expired") {
            stopPolling();
            setDmState({ status: "expired" });
          }
        } catch {
          // Keep polling on transient network blip
        }
      }, 1500);
    } catch {
      setDmState({ status: "error", error: "Network error" });
    }
  };

  const cancelDmLogin = () => {
    stopPolling();
    setDmState({ status: "idle" });
  };

  const effectiveState = isStreaming
    ? "working"
    : (botStatus?.state || "online");
  const statusLabel = effectiveState === "working"
    ? (botStatus && botStatus.inFlightCount > 0 ? `Working (${botStatus.inFlightCount})` : "Working")
    : effectiveState === "degraded"
      ? "Degraded"
      : "Online";

  return (
    <>
    <header className={styles.header}>
      <div className={styles.headerContent}>
        <div className={styles.titleGroup}>
          <span className={styles.sparkIcon + (isStreaming ? " " + styles.sparkActive : "")} aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 2L14.6 9.4L22 12L14.6 14.6L12 22L9.4 14.6L2 12L9.4 9.4L12 2Z"
                fill="url(#skynet-header-grad)"
              />
              <defs>
                <linearGradient id="skynet-header-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
                  <stop stopColor="#4b90ff" />
                  <stop offset="0.52" stopColor="#9b72cb" />
                  <stop offset="1" stopColor="#63d2ff" />
                </linearGradient>
              </defs>
            </svg>
          </span>
          <span className={styles.titleText}>Skynet AI Interface</span>
          <button
            type="button"
            className={styles.statusPill}
            onClick={() => {
              const next = !statusOpen;
              setStatusOpen(next);
              if (next) fetchBotStatus();
            }}
            aria-expanded={statusOpen}
            title="View live Skynet node health, active tasks, and scheduled jobs"
          >
            <span
              className={
                styles.statusDot +
                " " +
                (effectiveState === "working"
                  ? styles.statusWorking
                  : effectiveState === "degraded"
                    ? styles.statusDegraded
                    : styles.statusOnline)
              }
              aria-hidden="true"
            />
            <span>{statusLabel}</span>
          </button>
          {user?.isOwner && onSelectTab && (
            <div className={styles.tabSwitcher} role="tablist" aria-label="Workspace view">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "home"}
                className={styles.tabBtn + (activeTab === "home" ? " " + styles.tabBtnActive : "")}
                onClick={() => onSelectTab("home")}
              >
                🏠 Home
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "chat"}
                className={styles.tabBtn + (activeTab === "chat" ? " " + styles.tabBtnActive : "")}
                onClick={() => onSelectTab("chat")}
              >
                Chat
              </button>
            </div>
          )}
        </div>

        <div className={styles.authGroup}>
          {isSpeaking && onStopSpeaking && (
            <button
              type="button"
              className={styles.speakingBtn}
              onClick={onStopSpeaking}
              title="Stop speaking"
              aria-label="Stop speaking"
            >
              ⏹ Stop
            </button>
          )}
          {onToggleVoice && (
            <button
              type="button"
              className={styles.voiceToggleBtn + (voiceEnabled ? " " + styles.voiceActive : "")}
              onClick={onToggleVoice}
              title={voiceEnabled ? "Hands-free Voice Mode ON (auto-send + auto-read)" : "Enable Hands-free Voice Mode"}
              aria-pressed={voiceEnabled}
              aria-label="Toggle hands-free voice mode"
            >
              {voiceEnabled ? "🔊 Voice" : "🔇"}
            </button>
          )}
          {user ? (
            <>
              <div className={styles.profileBadge}>
                {user.avatar && (
                  <img src={user.avatar} alt="Avatar" className={styles.userAvatar} />
                )}
                <span>{user.isOwner ? "👑 " : ""}{user.displayName || user.username}</span>
              </div>
              <button type="button" className={styles.logoutBtn} onClick={onLogout}>
                Logout
              </button>
            </>
          ) : dmState.status === "pending" ? (
            <div className={styles.dmPendingBadge}>
              <span className={styles.dmDot} aria-hidden="true" />
              <span>Check Discord DM · <strong>{dmState.code}</strong></span>
              <button type="button" className={styles.dmCancelBtn} onClick={cancelDmLogin} aria-label="Cancel login">
                ×
              </button>
            </div>
          ) : dmState.status === "input" || dmState.status === "requesting" || dmState.status === "error" ? (
            <form className={styles.dmForm} onSubmit={submitDmLogin}>
              <input
                type="text"
                value={dmUsername}
                onChange={(e) => setDmUsername(e.target.value)}
                placeholder="Discord username"
                className={styles.dmInput}
                autoFocus
                disabled={dmState.status === "requesting"}
                aria-label="Discord username"
              />
              <button
                type="submit"
                className={styles.dmLoginBtn}
                disabled={dmState.status === "requesting" || !dmUsername.trim()}
              >
                {dmState.status === "requesting" ? "Sending..." : "Send DM"}
              </button>
              <button type="button" className={styles.dmCancelBtn} onClick={cancelDmLogin} aria-label="Cancel">
                ×
              </button>
              {dmState.status === "error" && dmState.error && (
                <span className={styles.dmErrorText} title={dmState.error}>{dmState.error}</span>
              )}
            </form>
          ) : (
            <>
              <button
                type="button"
                className={styles.dmLoginBtn}
                onClick={() => setDmState({ status: "input" })}
                title="Approve login with one tap in your Discord DM"
              >
                {dmState.status === "denied"
                  ? "Denied · DM Login"
                  : dmState.status === "expired"
                    ? "Expired · DM Login"
                    : "DM Login"}
              </button>
              {providers.map((p) => (
                <a
                  key={p.name}
                  href={"/api/chat/auth/" + p.name + "/login"}
                  className={styles.authBtn + (p.name === "twitch" ? " " + styles.twitchBtn : "")}
                >
                  {p.displayName}
                </a>
              ))}
            </>
          )}
        </div>
      </div>
    </header>
    {statusOpen && (
      <StatusDrawer
        status={botStatus}
        loading={statusLoading}
        onRefresh={fetchBotStatus}
        onClose={() => setStatusOpen(false)}
      />
    )}
    </>
  );
};
