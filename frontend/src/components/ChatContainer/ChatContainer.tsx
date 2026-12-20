import React, { useEffect, useRef, useState } from "react";
import styles from "./ChatContainer.module.css";
import { MessageBubble } from "../MessageBubble/MessageBubble";
import { ThinkingIndicator } from "../ThinkingIndicator/ThinkingIndicator";
import { PromptCard } from "../PromptCard/PromptCard";
import type { AuthUser, ChatMessage, WebPrompt } from "../../types";

interface ChatContainerProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  isRecovering?: boolean;
  thinkingStatus: string | null;
  activitySteps?: string[];
  activePrompt?: WebPrompt | null;
  user?: AuthUser | null;
  onQuickPrompt?: (text: string) => void;
  onAnswerPrompt?: (promptId: string, answer: string) => void;
  speakingId?: string | null;
  onSpeak?: (text: string, id: string) => void;
  onStopSpeaking?: () => void;
}

const SUGGESTION_CARDS = [
  {
    icon: "🌐",
    title: "Browse a live site",
    subtitle: "Check JS-rendered menus, store locators, or prices",
    prompt: "Use browse_page to check live store availability near me"
  },
  {
    icon: "🔎",
    title: "Research the web",
    subtitle: "Fast SearXNG search + live public APIs",
    prompt: "Search the web for the latest tech and AI news today"
  },
  {
    icon: "📅",
    title: "Calendar & reminders",
    subtitle: "Check upcoming anime releases or schedule a task",
    prompt: "What's coming up on my calendar this week?"
  },
  {
    icon: "🖥️",
    title: "System diagnostics",
    subtitle: "Inspect host stats, models, or recent logs",
    prompt: "Check current host stats and Ollama model status"
  }
];

export const ChatContainer: React.FC<ChatContainerProps> = ({
  messages,
  isStreaming,
  isRecovering = false,
  thinkingStatus,
  activitySteps = [],
  activePrompt = null,
  user = null,
  onQuickPrompt,
  onAnswerPrompt,
  speakingId = null,
  onSpeak,
  onStopSpeaking
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [isNearBottom, setIsNearBottom] = useState(true);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsNearBottom(distanceFromBottom < 140);
  };

  useEffect(() => {
    if (isNearBottom && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [messages, isStreaming, thinkingStatus, activePrompt, isNearBottom]);

  const scrollToBottom = () => {
    if (containerRef.current) {
      containerRef.current.scrollTo({
        top: containerRef.current.scrollHeight,
        behavior: "smooth"
      });
    }
  };

  const greetingName = user?.displayName || user?.username;

  return (
    <main className={styles.mainWrap}>
      <div ref={containerRef} className={styles.container} onScroll={handleScroll}>
        <div className={styles.messagesList}>
          {messages.length === 0 && !isStreaming ? (
            <div className={styles.emptyState}>
              <h1 className={styles.greeting}>
                {greetingName ? `Hello, ${greetingName}` : "Hello"}
              </h1>
              <p className={styles.greetingSub}>
                What can Skynet research, browse, or automate for you?
              </p>
              {onQuickPrompt && (
                <div className={styles.suggestionsGrid}>
                  {SUGGESTION_CARDS.map((card) => (
                    <button
                      key={card.title}
                      type="button"
                      className={styles.suggestionCard}
                      onClick={() => onQuickPrompt(card.prompt)}
                    >
                      <span className={styles.cardIcon} aria-hidden="true">{card.icon}</span>
                      <span className={styles.cardTitle}>{card.title}</span>
                      <span className={styles.cardSub}>{card.subtitle}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            messages.map((msg, idx) => {
              const msgId = String(idx);
              return (
                <MessageBubble
                  key={idx + "_" + (msg.timestamp || 0)}
                  message={msg}
                  isSpeaking={speakingId === msgId}
                  onSpeak={onSpeak ? () => onSpeak(msg.content, msgId) : undefined}
                  onStopSpeaking={onStopSpeaking}
                />
              );
            })
          )}

          {activePrompt && onAnswerPrompt && (
            <PromptCard prompt={activePrompt} onAnswer={onAnswerPrompt} />
          )}

          {isStreaming && thinkingStatus && (
            <ThinkingIndicator
              statusText={thinkingStatus}
              activitySteps={activitySteps}
              isRecovering={isRecovering}
            />
          )}
        </div>
      </div>

      {!isNearBottom && messages.length > 0 && (
        <button
          type="button"
          className={styles.scrollBottomBtn}
          onClick={scrollToBottom}
          aria-label="Scroll to latest message"
        >
          ↓
        </button>
      )}
    </main>
  );
};
