import React, { useEffect, useState } from "react";
import styles from "./PromptCard.module.css";
import type { WebPrompt } from "../../types";

interface PromptCardProps {
  prompt: WebPrompt;
  onAnswer: (promptId: string, answer: string) => void;
}

export const PromptCard: React.FC<PromptCardProps> = ({ prompt, onAnswer }) => {
  const [customReply, setCustomReply] = useState("");
  const [remaining, setRemaining] = useState(prompt.timeoutSeconds);

  useEffect(() => {
    setRemaining(prompt.timeoutSeconds);
    const interval = setInterval(() => {
      setRemaining((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(interval);
  }, [prompt.id, prompt.timeoutSeconds]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customReply.trim()) return;
    onAnswer(prompt.id, customReply.trim());
    setCustomReply("");
  };

  return (
    <div className={styles.promptWrapper} role="region" aria-label="Clarification needed">
      <div className={styles.promptCard}>
        <div className={styles.headerRow}>
          <span className={styles.badge}>Quick Clarification</span>
          <span className={styles.countdown}>
            {prompt.defaultOption
              ? `Defaults to "${prompt.defaultOption}" in ${remaining}s`
              : `Expires in ${remaining}s`}
          </span>
        </div>

        <p className={styles.question}>{prompt.question}</p>

        {prompt.options.length > 0 && (
          <div className={styles.optionsRow}>
            {prompt.options.map((opt, idx) => {
              const isDefault = prompt.defaultOption
                ? opt.toLowerCase() === prompt.defaultOption.toLowerCase()
                : idx === 0;
              return (
                <button
                  key={opt + idx}
                  type="button"
                  className={styles.optionBtn + (isDefault ? " " + styles.primaryOption : "")}
                  onClick={() => onAnswer(prompt.id, opt)}
                >
                  {opt}
                </button>
              );
            })}
          </div>
        )}

        <form className={styles.customForm} onSubmit={handleSubmit}>
          <label htmlFor={`prompt-reply-${prompt.id}`} className="visually-hidden">
            Custom reply
          </label>
          <input
            id={`prompt-reply-${prompt.id}`}
            type="text"
            className={styles.customInput}
            value={customReply}
            onChange={(e) => setCustomReply(e.target.value)}
            placeholder={prompt.options.length > 0 ? "Or type a custom answer..." : "Type your answer..."}
          />
          <button type="submit" className={styles.replyBtn} disabled={!customReply.trim()}>
            Reply
          </button>
        </form>
      </div>
    </div>
  );
};
