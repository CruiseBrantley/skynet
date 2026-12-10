import React, { useEffect, useState } from "react";
import styles from "./ThinkingIndicator.module.css";

interface ThinkingIndicatorProps {
  statusText?: string | null;
  activitySteps?: string[];
  isRecovering?: boolean;
}

export const ThinkingIndicator: React.FC<ThinkingIndicatorProps> = ({
  statusText,
  activitySteps = [],
  isRecovering = false
}) => {
  const [elapsedSec, setElapsedSec] = useState(0);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setElapsedSec(0);
    const interval = setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  const displayStatus = (statusText || "Skynet is thinking...")
    .replace(/^\*+|\*+$/g, "")
    .trim();

  const hasSteps = activitySteps.length > 0;

  return (
    <div className={styles.thinkingWrapper}>
      <div className={styles.avatarCol} aria-hidden="true">
        <span className={styles.sparkSpinner}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
            <path
              d="M12 2L14.6 9.4L22 12L14.6 14.6L12 22L9.4 14.6L2 12L9.4 9.4L12 2Z"
              fill="url(#skynet-think-grad)"
            />
            <defs>
              <linearGradient id="skynet-think-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
                <stop stopColor="#4b90ff" />
                <stop offset="0.52" stopColor="#9b72cb" />
                <stop offset="1" stopColor="#63d2ff" />
              </linearGradient>
            </defs>
          </svg>
        </span>
      </div>

      <div className={styles.contentCol}>
        <div
          className={styles.thinkingCard + (isRecovering ? " " + styles.recoveringCard : "")}
          role="status"
          aria-live="polite"
        >
          <div className={styles.topRow}>
            <span className={styles.statusText}>{displayStatus}</span>
            <div className={styles.rightMeta}>
              {elapsedSec >= 2 && (
                <span className={styles.elapsed}>{elapsedSec}s</span>
              )}
              {hasSteps && (
                <button
                  type="button"
                  className={styles.stepsToggle}
                  onClick={() => setExpanded((v) => !v)}
                  aria-expanded={expanded}
                >
                  {activitySteps.length} {activitySteps.length === 1 ? "step" : "steps"} {expanded ? "▴" : "▾"}
                </button>
              )}
            </div>
          </div>

          <div className={styles.shimmerBar} aria-hidden="true" />

          {expanded && hasSteps && (
            <ul className={styles.stepsList}>
              {activitySteps.map((step, i) => (
                <li key={i} className={styles.stepItem}>
                  <span className={styles.stepDot} aria-hidden="true" />
                  <span>{step}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
};
