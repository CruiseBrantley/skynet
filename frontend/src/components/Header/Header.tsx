import React from "react";
import styles from "./Header.module.css";
import type { AuthUser, AuthProvider } from "../../types";

interface HeaderProps {
  user: AuthUser | null;
  providers: AuthProvider[];
  onLogout: () => void;
  isStreaming?: boolean;
}

export const Header: React.FC<HeaderProps> = ({ user, providers, onLogout, isStreaming }) => {
  return (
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
          <span className={styles.modelPill}>Qwen4 35B</span>
        </div>

        <div className={styles.authGroup}>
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
          ) : (
            providers.length > 0 ? (
              providers.map((p) => (
                <a
                  key={p.name}
                  href={"/api/chat/auth/" + p.name + "/login"}
                  className={styles.authBtn + (p.name === "twitch" ? " " + styles.twitchBtn : "")}
                >
                  Login with {p.displayName}
                </a>
              ))
            ) : (
              <span className={styles.profileBadge}>Guest</span>
            )
          )}
        </div>
      </div>
    </header>
  );
};
