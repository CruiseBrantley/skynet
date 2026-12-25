import React, { useState, useEffect, useRef } from "react";
import styles from "./App.module.css";
import { Header } from "./components/Header/Header";
import { ChatContainer } from "./components/ChatContainer/ChatContainer";
import { ChatInput } from "./components/ChatInput/ChatInput";
import { HomeDashboard } from "./components/HomeDashboard/HomeDashboard";
import { useChat } from "./hooks/useChat";
import { useVoice } from "./hooks/useVoice";
import type { AuthUser, AuthProvider } from "./types";

export const App: React.FC = () => {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [homeAccess, setHomeAccess] = useState(false);
  const [activeTab, setActiveTab] = useState<"chat" | "home">(() => {
    const p = window.location.pathname.toLowerCase();
    return p.startsWith("/chat") ? "chat" : "home";
  });
  const [providers, setProviders] = useState<AuthProvider[]>([
    { name: "discord", displayName: "Discord" },
    { name: "twitch", displayName: "Twitch" }
  ]);

  useEffect(() => {
    async function fetchAuth() {
      try {
        const [meRes, provRes] = await Promise.all([
          fetch("/api/chat/auth/me"),
          fetch("/api/chat/auth/providers")
        ]);
        const meData = meRes.ok ? await meRes.json() : { authenticated: false };
        const provData = provRes.ok ? await provRes.json() : null;

        if (meData.authenticated && meData.user) {
          setUser(meData.user);
        } else {
          setUser(null);
        }
        setHomeAccess(Boolean(meData.homeAccess || meData.user?.isOwner));

        if (provData && Array.isArray(provData.providers) && provData.providers.length > 0) {
          setProviders(provData.providers);
        }
      } catch (err) {
        console.error("Auth init failed:", err);
      }
    }
    fetchAuth();
  }, []);

  const handleLogout = async () => {
    try {
      await fetch("/api/chat/auth/logout", { method: "POST" });
      window.location.reload();
    } catch (e) {
      console.error("Logout failed:", e);
    }
  };

  const {
    messages,
    isStreaming,
    isRecovering,
    thinkingStatus,
    activitySteps,
    activePrompt,
    sendMessage,
    stopStreaming,
    answerPrompt
  } = useChat(user);

  const {
    voiceEnabled,
    toggleVoiceMode,
    isListening,
    isTranscribing,
    micSupported,
    micError,
    toggleListening,
    speakingId,
    speak,
    stopSpeaking
  } = useVoice();

  // Auto-read newly completed assistant replies when Voice Mode is enabled
  const wasStreamingRef = useRef(false);
  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming && voiceEnabled && messages.length > 0) {
      const last = messages[messages.length - 1];
      if (last && last.role === "assistant" && last.content) {
        speak(last.content, String(messages.length - 1));
      }
    }
    wasStreamingRef.current = isStreaming;
  }, [isStreaming, voiceEnabled, messages, speak]);

  const canAccessHome = Boolean(user?.isOwner || homeAccess);
  const currentTab: "chat" | "home" = canAccessHome ? activeTab : "chat";

  const handleSelectTab = (tab: "chat" | "home") => {
    setActiveTab(tab);
    try {
      const targetPath = tab === "home" ? "/" : "/chat";
      if (window.location.pathname !== targetPath) {
        window.history.replaceState(null, "", targetPath);
      }
    } catch {
      // ignore history errors
    }
  };

  const chatPane = (
    <div className={styles.chatPane}>
      <ChatContainer
        messages={messages}
        isStreaming={isStreaming}
        isRecovering={isRecovering}
        thinkingStatus={thinkingStatus}
        activitySteps={activitySteps}
        activePrompt={activePrompt}
        user={user}
        onQuickPrompt={sendMessage}
        onAnswerPrompt={answerPrompt}
        speakingId={speakingId}
        onSpeak={speak}
        onStopSpeaking={stopSpeaking}
      />
      <ChatInput
        onSend={sendMessage}
        onStop={stopStreaming}
        disabled={isStreaming}
        isListening={isListening}
        isTranscribing={isTranscribing}
        micSupported={micSupported}
        micError={micError}
        voiceEnabled={voiceEnabled}
        onToggleMic={toggleListening}
      />
    </div>
  );

  return (
    <div className={styles.appContainer}>
      <Header
        user={user}
        providers={providers}
        onLogout={handleLogout}
        isStreaming={isStreaming}
        voiceEnabled={voiceEnabled}
        onToggleVoice={toggleVoiceMode}
        isSpeaking={Boolean(speakingId)}
        onStopSpeaking={stopSpeaking}
        activeTab={currentTab}
        onSelectTab={canAccessHome ? handleSelectTab : undefined}
      />
      {currentTab === "home" ? (
        <HomeDashboard
          isOwner={Boolean(user?.isOwner)}
          homeCommand={{
            isListening,
            isTranscribing,
            micSupported,
            voiceEnabled,
            onToggleMic: toggleListening,
            onSpeak: speak,
            onOpenChat: () => handleSelectTab("chat")
          }}
        />
      ) : (
        chatPane
      )}
    </div>
  );
};
