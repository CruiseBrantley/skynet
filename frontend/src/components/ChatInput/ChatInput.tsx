import React, { useId, useRef, useState } from "react";
import styles from "./ChatInput.module.css";
import type { ChatAttachment } from "../../types";

interface ChatInputProps {
  onSend: (text: string, attachments?: ChatAttachment[]) => void;
  onStop?: () => void;
  disabled: boolean;
}

const MAX_ATTACHMENTS = 4;
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

function readFileAsAttachment(file: File): Promise<ChatAttachment | null> {
  if (file.size > MAX_FILE_BYTES) return Promise.resolve(null);
  return new Promise((resolve) => {
    const reader = new FileReader();
    const isImage = file.type.startsWith("image/");
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      if (!result) return resolve(null);
      resolve({
        name: file.name || (isImage ? "pasted-image.png" : "file.txt"),
        type: file.type || "text/plain",
        data: result
      });
    };
    reader.onerror = () => resolve(null);
    if (isImage) {
      reader.readAsDataURL(file);
    } else {
      reader.readAsText(file);
    }
  });
}

export const ChatInput: React.FC<ChatInputProps> = ({ onSend, onStop, disabled }) => {
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();

  const addFiles = async (files: FileList | File[]) => {
    const list = Array.from(files).slice(0, MAX_ATTACHMENTS - attachments.length);
    if (list.length === 0) return;
    const loaded = (await Promise.all(list.map(readFileAsAttachment))).filter(Boolean) as ChatAttachment[];
    if (loaded.length > 0) {
      setAttachments((prev) => [...prev, ...loaded].slice(0, MAX_ATTACHMENTS));
    }
  };

  const removeAttachment = (index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  };

  const submitMessage = () => {
    if ((!text.trim() && attachments.length === 0) || disabled) return;
    if (attachments.length > 0) {
      onSend(text, attachments);
    } else {
      onSend(text);
    }
    setText("");
    setAttachments([]);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  };

  const handleFormSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    submitMessage();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      // IME-safe submit guard (including Safari WebKit keyCode 229 fallback)
      if (e.nativeEvent.isComposing || e.keyCode === 229) {
        return;
      }
      submitMessage();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      addFiles(pastedFiles);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(e.target.value);
    if (textareaRef.current && !(typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content"))) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 160) + "px";
    }
  };

  return (
    <footer className={styles.footer}>
      <form
        className={styles.composerPill + (isDragging ? " " + styles.dragging : "")}
        onSubmit={handleFormSubmit}
        onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
        }}
      >
        {attachments.length > 0 && (
          <div className={styles.attachmentsBar}>
            {attachments.map((att, idx) => {
              const isImg = att.type.startsWith("image/") || att.data.startsWith("data:image/");
              return (
                <div key={att.name + idx} className={styles.attChip}>
                  {isImg ? (
                    <img src={att.data} alt={att.name} className={styles.attThumb} />
                  ) : (
                    <span className={styles.attIcon} aria-hidden="true">📄</span>
                  )}
                  <span className={styles.attName}>{att.name}</span>
                  <button
                    type="button"
                    className={styles.attRemove}
                    onClick={() => removeAttachment(idx)}
                    aria-label={`Remove ${att.name}`}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className={styles.inputRow}>
          <input
            ref={fileInputRef}
            type="file"
            className="visually-hidden"
            multiple
            accept="image/*,.txt,.md,.json,.csv,.js,.ts,.tsx,.py,.html,.css,.log"
            onChange={(e) => {
              if (e.target.files?.length) addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            className={styles.attachBtn}
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || attachments.length >= MAX_ATTACHMENTS}
            aria-label="Attach image or file"
            title="Attach image or file (or paste screenshot)"
          >
            +
          </button>

          <label htmlFor={inputId} className="visually-hidden">
            Message Skynet
          </label>
          <textarea
            id={inputId}
            ref={textareaRef}
            className={styles.input}
            value={text}
            onChange={handleChange}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder="Message Skynet or enter /command..."
            rows={1}
            disabled={disabled}
          />
          <div className={styles.actions}>
            {disabled && onStop && (
              <button
                type="button"
                className={styles.stopBtn}
                onClick={onStop}
                aria-label="Stop generating"
              >
                Stop
              </button>
            )}
            <button
              type="submit"
              className={styles.sendBtn}
              disabled={disabled || (!text.trim() && attachments.length === 0)}
            >
              Send
            </button>
          </div>
        </div>
      </form>
      <p className={styles.hint}>
        Attach or paste images &amp; files • Enter to send, Shift+Enter for newline.
      </p>
    </footer>
  );
};
