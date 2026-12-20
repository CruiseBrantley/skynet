import React, { useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import styles from "./MessageBubble.module.css";
import type { ChatMessage } from "../../types";

interface MessageBubbleProps {
  message: ChatMessage;
  isSpeaking?: boolean;
  onSpeak?: () => void;
  onStopSpeaking?: () => void;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_) {}

  try {
    const previousFocus = document.activeElement as HTMLElement | null;
    const field = Object.assign(document.createElement("textarea"), { value: text });
    field.setAttribute("readonly", "");
    field.style.cssText = "position:fixed;inset-block-start:0;opacity:0";
    document.body.append(field);
    field.select();
    const ok = document.execCommand("copy");
    field.remove();
    previousFocus?.focus({ preventScroll: true });
    return ok;
  } catch (_) {
    return false;
  }
}

const CopyAction: React.FC<{ text: string; label: string; compact?: boolean }> = ({
  text,
  label,
  compact = false
}) => {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [liveMsg, setLiveMsg] = useState("");
  const timerRef = useRef<number | null>(null);
  const toggleRef = useRef(false);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(text);
    if (timerRef.current) window.clearTimeout(timerRef.current);
    setStatus(ok ? "copied" : "failed");
    toggleRef.current = !toggleRef.current;
    // Alternate trailing NBSP so VoiceOver re-announces repeated copies
    setLiveMsg((ok ? "Copied" : "Copy failed") + (toggleRef.current ? "" : "\u00A0"));
    timerRef.current = window.setTimeout(() => {
      setStatus("idle");
      setLiveMsg("");
    }, 2000);
  };

  return (
    <span className={styles.copyWrap}>
      <button
        type="button"
        className={styles.copyBtn + (compact ? " " + styles.copyBtnCompact : "")}
        onClick={handleCopy}
        aria-label={label}
        data-copied={status === "copied" ? "" : undefined}
        data-failed={status === "failed" ? "" : undefined}
      >
        {status === "copied" ? (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
            <path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
        )}
        <span>{status === "copied" ? "Copied" : status === "failed" ? "Failed" : "Copy"}</span>
      </button>
      <span className="visually-hidden" role="status">
        {liveMsg}
      </span>
    </span>
  );
};

export const MessageBubble: React.FC<MessageBubbleProps> = ({
  message,
  isSpeaking = false,
  onSpeak,
  onStopSpeaking
}) => {
  const isUser = message.role === "user";
  const sourceBadge = message.source === "discord"
    ? "Discord"
    : message.source === "cli"
    ? "CLI"
    : null;

  const timeStr = message.timestamp
    ? new Date(message.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "";

  const authorLabel = message.author || (isUser ? "You" : "Skynet");

  if (isUser) {
    return (
      <div className={styles.userRow}>
        <div className={styles.userBubble}>
          <div className={styles.userContent}>{message.content}</div>
        </div>
        <div className={styles.userMeta}>
          <span>{authorLabel}</span>
          {sourceBadge && <span className={styles.sourcePill}>{sourceBadge}</span>}
          {timeStr && <span>{timeStr}</span>}
        </div>
      </div>
    );
  }

  return (
    <article className={styles.assistantRow}>
      <div className={styles.assistantAvatar} aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
          <path
            d="M12 2L14.6 9.4L22 12L14.6 14.6L12 22L9.4 14.6L2 12L9.4 9.4L12 2Z"
            fill="url(#skynet-msg-grad)"
          />
          <defs>
            <linearGradient id="skynet-msg-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
              <stop stopColor="#4b90ff" />
              <stop offset="0.52" stopColor="#9b72cb" />
              <stop offset="1" stopColor="#63d2ff" />
            </linearGradient>
          </defs>
        </svg>
      </div>

      <div className={styles.assistantBody}>
        <div className={styles.assistantHeader}>
          <span className={styles.assistantName}>{authorLabel}</span>
          {sourceBadge && <span className={styles.sourcePill}>{sourceBadge}</span>}
          {timeStr && <span className={styles.timeText}>{timeStr}</span>}
        </div>

        <div className={styles.markdownContent}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              pre({ children }) {
                const codeEl = React.Children.toArray(children)[0] as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;
                const langMatch = /language-(\w+)/.exec(codeEl?.props?.className || "");
                const rawCode = String(codeEl?.props?.children || "").replace(/\n$/, "");
                return (
                  <div className={styles.codeBlock}>
                    <div className={styles.codeHeader}>
                      <span className={styles.codeLang}>{langMatch ? langMatch[1] : "code"}</span>
                      <CopyAction text={rawCode} label={`Copy ${langMatch ? langMatch[1] : "code"} snippet`} compact />
                    </div>
                    <pre className={styles.pre} tabIndex={0}>
                      {children}
                    </pre>
                  </div>
                );
              },
              a({ href, children }) {
                return (
                  <a href={href} target="_blank" rel="noopener noreferrer">
                    {children}
                  </a>
                );
              }
            }}
          >
            {message.content}
          </ReactMarkdown>
        </div>

        <div className={styles.assistantFooter}>
          <CopyAction text={message.content} label="Copy Skynet response" compact />
          {onSpeak && (
            <button
              type="button"
              className={styles.copyBtn}
              onClick={isSpeaking ? onStopSpeaking : onSpeak}
              aria-label={isSpeaking ? "Stop reading response" : "Read response aloud"}
              title={isSpeaking ? "Stop reading" : "Listen"}
            >
              <span>{isSpeaking ? "⏹ Stop" : "🔊 Listen"}</span>
            </button>
          )}
        </div>
      </div>
    </article>
  );
};
