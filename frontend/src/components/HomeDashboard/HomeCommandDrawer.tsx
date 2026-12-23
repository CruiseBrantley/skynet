import React, { useState, useEffect, useRef } from "react";
import styles from "./HomeDashboard.module.css";

interface HomeThreadMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  engine?: "assist" | "skynet";
  elapsedMs?: number;
}

export interface HomeCommandProps {
  isListening: boolean;
  isTranscribing: boolean;
  micSupported: boolean;
  voiceEnabled?: boolean;
  onToggleMic: (onTranscript: (text: string) => void) => void;
  onSpeak?: (text: string, id: string) => void;
  onOpenChat: () => void;
}

const QUICK_CHIPS = [
  "What is the hallway temperature?",
  "What lights are on?",
  "Turn off garage lights",
  "Set hallway to 70"
];

export const HomeCommandDrawer: React.FC<HomeCommandProps> = ({
  isListening,
  isTranscribing,
  micSupported,
  voiceEnabled = false,
  onToggleMic,
  onSpeak,
  onOpenChat
}) => {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [messages, setMessages] = useState<HomeThreadMessage[]>(() => {
    try {
      const raw = window.sessionStorage.getItem("skynet_home_thread");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.slice(-20) : [];
    } catch {
      return [];
    }
  });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    try {
      window.sessionStorage.setItem("skynet_home_thread", JSON.stringify(messages.slice(-20)));
    } catch {
      // ignore storage errors
    }
  }, [messages]);

  useEffect(() => {
    if (open && listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, open, sending]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen(true);
        window.setTimeout(() => inputRef.current?.focus(), 40);
      } else if (e.key === "Escape" && open) {
        setOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const sendCommand = async (rawText: string) => {
    const text = rawText.trim();
    if (!text || sending) return;

    const userMsg: HomeThreadMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: text
    };
    const nextHistory = [...messages.slice(-8), userMsg].map((m) => ({ role: m.role, content: m.content }));
    setMessages((prev) => [...prev, userMsg]);
    setInput("");
    setOpen(true);
    setSending(true);

    try {
      const res = await fetch("/api/chat/home/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ message: text, history: nextHistory.slice(0, -1) })
      });
      const data = await res.json().catch(() => ({}));
      const replyText = res.ok && data.ok
        ? String(data.reply || "Done.")
        : String(data.error || "Could not complete that request.");
      const botMsg: HomeThreadMessage = {
        id: `a-${Date.now()}`,
        role: "assistant",
        content: replyText,
        engine: data.engine === "assist" ? "assist" : "skynet",
        elapsedMs: typeof data.elapsedMs === "number" ? data.elapsedMs : undefined
      };
      setMessages((prev) => [...prev, botMsg]);
      if (voiceEnabled && onSpeak && replyText) {
        onSpeak(replyText, botMsg.id);
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        { id: `e-${Date.now()}`, role: "assistant", content: "Network error reaching Skynet." }
      ]);
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    sendCommand(input);
  };

  return (
    <>
      {/* Centered Floating Command Bar */}
      <div className={styles.floatingBarWrap}>
        <form className={styles.floatingBar} onSubmit={handleSubmit}>
          {micSupported && (
            <button
              type="button"
              className={styles.quickMicBtn + (isListening ? " " + styles.quickMicListening : "")}
              disabled={isTranscribing || sending}
              onClick={() =>
                onToggleMic((transcript) => {
                  if (transcript) {
                    setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
                    inputRef.current?.focus();
                  }
                })
              }
              title={isListening ? "Stop listening" : "Voice command"}
              aria-label="Voice command"
            >
              {isTranscribing ? "…" : isListening ? "⏹" : "🎤"}
            </button>
          )}
          <input
            ref={inputRef}
            type="text"
            className={styles.floatingInput}
            placeholder={isListening ? "Listening..." : "Ask Skynet or control your home..."}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={sending}
          />
          {input.trim() ? (
            <button type="submit" className={styles.quickSendBtn} disabled={sending}>
              {sending ? "…" : "Send"}
            </button>
          ) : (
            <button
              type="button"
              className={styles.drawerTogglePill}
              onClick={() => setOpen((v) => !v)}
              title="Toggle Home Command drawer (⌘K)"
            >
              <span>{messages.length > 0 ? `💬 ${messages.length}` : "⌘K"}</span>
            </button>
          )}
        </form>
      </div>

      {/* Frosted Slide-Over Drawer */}
      {open && (
        <div className={styles.slideOverBackdrop} onClick={() => setOpen(false)}>
          <aside
            className={styles.slideOverDrawer}
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label="Home Command Thread"
          >
            <div className={styles.slideOverHeader}>
              <div>
                <span className={styles.slideOverTitle}>✨ Home Command</span>
                <span className={styles.slideOverSub}>Isolated from Discord DMs</span>
              </div>
              <div className={styles.slideOverHeaderBtns}>
                {messages.length > 0 && (
                  <button
                    type="button"
                    className={styles.slideHeaderBtn}
                    onClick={() => setMessages([])}
                    title="Clear Home thread"
                  >
                    Clear
                  </button>
                )}
                <button
                  type="button"
                  className={styles.slideHeaderBtn}
                  onClick={() => {
                    setOpen(false);
                    onOpenChat();
                  }}
                >
                  Full Chat ↗
                </button>
                <button
                  type="button"
                  className={styles.slideCloseBtn}
                  onClick={() => setOpen(false)}
                  aria-label="Close drawer"
                >
                  ×
                </button>
              </div>
            </div>

            <div className={styles.slideOverBody} ref={listRef}>
              {messages.length === 0 ? (
                <div className={styles.slideEmptyState}>
                  <p className={styles.slideEmptyHint}>
                    Simple home controls run via <strong>HA Assist (~25 ms)</strong>. Complex requests automatically route to Skynet.
                  </p>
                  <div className={styles.slideChips}>
                    {QUICK_CHIPS.map((chip) => (
                      <button
                        key={chip}
                        type="button"
                        className={styles.slideChip}
                        onClick={() => sendCommand(chip)}
                      >
                        {chip}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                messages.map((m) => (
                  <div
                    key={m.id}
                    className={
                      styles.slideBubble +
                      " " +
                      (m.role === "user" ? styles.slideBubbleUser : styles.slideBubbleBot)
                    }
                  >
                    <div className={styles.slideBubbleText}>{m.content}</div>
                    {m.role === "assistant" && m.engine && (
                      <div className={styles.slideEngineMeta}>
                        <span
                          className={
                            m.engine === "assist" ? styles.engineBadgeAssist : styles.engineBadgeSkynet
                          }
                        >
                          {m.engine === "assist" ? "⚡ Assist" : "✦ Skynet"}
                          {m.elapsedMs !== undefined
                            ? ` · ${m.elapsedMs < 1000 ? `${m.elapsedMs}ms` : `${(m.elapsedMs / 1000).toFixed(1)}s`}`
                            : ""}
                        </span>
                      </div>
                    )}
                  </div>
                ))
              )}
              {sending && (
                <div className={styles.slideBubble + " " + styles.slideBubbleBot}>
                  <span className={styles.slideWorking}>Working...</span>
                </div>
              )}
            </div>

            <form className={styles.slideOverFooter} onSubmit={handleSubmit}>
              {micSupported && (
                <button
                  type="button"
                  className={styles.quickMicBtn + (isListening ? " " + styles.quickMicListening : "")}
                  disabled={isTranscribing || sending}
                  onClick={() =>
                    onToggleMic((transcript) => {
                      if (transcript) setInput((prev) => (prev ? `${prev} ${transcript}` : transcript));
                    })
                  }
                  aria-label="Voice command"
                >
                  {isTranscribing ? "…" : isListening ? "⏹" : "🎤"}
                </button>
              )}
              <input
                type="text"
                className={styles.quickChatInput}
                placeholder="Type a home command..."
                value={input}
                onChange={(e) => setInput(e.target.value)}
                disabled={sending}
              />
              <button type="submit" className={styles.quickSendBtn} disabled={sending || !input.trim()}>
                {sending ? "…" : "Send"}
              </button>
            </form>
          </aside>
        </div>
      )}
    </>
  );
};
