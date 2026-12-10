import { useState, useEffect, useCallback, useRef } from "react";
import type { ChatMessage, ChatAttachment, AuthUser, SSEPayload, WebPrompt } from "../types";

export function useChat(user: AuthUser | null) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [thinkingStatus, setThinkingStatus] = useState<string | null>(null);
  const [activitySteps, setActivitySteps] = useState<string[]>([]);
  const [activePrompt, setActivePrompt] = useState<WebPrompt | null>(null);
  const [isRecovering, setIsRecovering] = useState(false);

  const lastMessageIdRef = useRef<string | number | null>(null);
  const streamingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    streamingRef.current = isStreaming;
  }, [isStreaming]);

  const fetchHistoryRaw = useCallback(async (): Promise<ChatMessage[] | null> => {
    try {
      let res = await fetch("/api/chat/history?limit=40").catch(() => null);
      if (!res || !res.ok) {
        res = await fetch("/api/conversations/history?limit=40").catch(() => null);
      }
      if (res && res.ok) {
        const data = await res.json();
        if (Array.isArray(data.history)) {
          return data.history;
        }
      }
    } catch (_) {}
    return null;
  }, []);

  const loadHistory = useCallback(async (isInitial = false) => {
    if (streamingRef.current) return;
    const history = await fetchHistoryRaw();
    if (!history) return;

    if (history.length > 0) {
      const latest = history[history.length - 1];
      const latestId = latest.timestamp || latest.discordId || history.length;
      if (latestId !== lastMessageIdRef.current || isInitial) {
        lastMessageIdRef.current = latestId;
        setMessages(history);
      }
    } else if (isInitial) {
      setMessages([]);
    }
  }, [fetchHistoryRaw]);

  useEffect(() => {
    loadHistory(true);
    const interval = setInterval(() => {
      loadHistory(false);
    }, 5000);
    return () => clearInterval(interval);
  }, [loadHistory, user?.profileId]);

  const stopStreaming = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  const answerPrompt = useCallback(async (promptId: string, answer: string) => {
    const clean = answer.trim();
    if (!promptId || !clean) return;
    setActivePrompt(null);
    setThinkingStatus(`Continuing with "${clean.slice(0, 60)}"...`);
    try {
      await fetch(`/api/chat/prompt/${encodeURIComponent(promptId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ answer: clean })
      });
    } catch (_) {}
  }, []);

  const recoverFromStreamDrop = useCallback(async (sentAt: number): Promise<boolean> => {
    setIsRecovering(true);
    setThinkingStatus("Reconnecting — waiting for Skynet to finish...");

    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      const history = await fetchHistoryRaw();
      if (history && history.length > 0) {
        const latest = history[history.length - 1];
        if (latest.role === "assistant" && (latest.timestamp || 0) >= sentAt - 2000) {
          lastMessageIdRef.current = latest.timestamp || latest.discordId || history.length;
          setMessages(history);
          setIsRecovering(false);
          return true;
        }
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        const onVisible = () => {
          if (document.visibilityState === "visible") {
            clearTimeout(timer);
            document.removeEventListener("visibilitychange", onVisible);
            resolve(undefined);
          }
        };
        document.addEventListener("visibilitychange", onVisible, { once: true });
      });
    }

    setIsRecovering(false);
    return false;
  }, [fetchHistoryRaw]);

  const sendMessage = async (text: string, attachments: ChatAttachment[] = []) => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || isStreaming) return;

    const authorName = user?.displayName || user?.username || "User";
    const sentAt = Date.now();
    const attachmentSummary = attachments.length > 0
      ? `\n\n${attachments.map((a) => `📎 ${a.name}`).join("  ")}`
      : "";
    const optimisticUserMsg: ChatMessage = {
      role: "user",
      content: (trimmed || "Attached file(s)") + attachmentSummary,
      author: authorName,
      source: "web",
      timestamp: sentAt
    };

    setMessages((prev) => [...prev, optimisticUserMsg]);
    setIsStreaming(true);
    setThinkingStatus("Skynet is thinking...");
    setActivitySteps([]);
    setActivePrompt(null);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          stream: true,
          author: authorName,
          ...(attachments.length > 0 ? { attachments } : {})
        }),
        signal: controller.signal
      });

      if (!response.body) {
        throw new Error("ReadableStream not supported in this environment");
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let assistantText = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;

          const jsonStr = line.replace(/^data:\s*/, "");
          if (!jsonStr) continue;

          try {
            const payload: SSEPayload = JSON.parse(jsonStr);

            if (payload.keepalive) continue;

            if (payload.prompt) {
              setActivePrompt(payload.prompt);
              setThinkingStatus(`Waiting for your answer: ${payload.prompt.question}`);
            }

            if (payload.promptResolved) {
              setActivePrompt((cur) => (cur && cur.id === payload.promptResolved?.id ? null : cur));
            }

            if (payload.status) {
              const cleaned = payload.status.replace(/^\*+|\*+$/g, "").trim();
              setThinkingStatus(cleaned);
              if (cleaned && !cleaned.toLowerCase().startsWith("skynet is thinking")) {
                setActivitySteps((prev) => {
                  const items = cleaned.split("\n").map((s) => s.trim()).filter(Boolean);
                  const merged = [...prev];
                  for (const item of items) {
                    if (!merged.includes(item)) merged.push(item);
                  }
                  return merged.slice(-12);
                });
              }
            }

            if (payload.token) {
              setThinkingStatus(null);
              assistantText += payload.token;
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                if (last && last.role === "assistant") {
                  copy[copy.length - 1] = { ...last, content: assistantText };
                  return copy;
                }
                return [
                  ...copy,
                  {
                    role: "assistant",
                    content: assistantText,
                    author: "Skynet",
                    source: "local",
                    timestamp: Date.now()
                  }
                ];
              });
            }

            if (payload.done && payload.replyContent) {
              setThinkingStatus(null);
              setActivePrompt(null);
              assistantText = payload.replyContent;
              setMessages((prev) => {
                const copy = [...prev];
                const last = copy[copy.length - 1];
                if (last && last.role === "assistant") {
                  copy[copy.length - 1] = { ...last, content: assistantText };
                  return copy;
                }
                return [
                  ...copy,
                  {
                    role: "assistant",
                    content: assistantText,
                    author: "Skynet",
                    source: "local",
                    timestamp: Date.now()
                  }
                ];
              });
            }

            if (payload.error) {
              setThinkingStatus(null);
              setActivePrompt(null);
              setMessages((prev) => [
                ...prev,
                {
                  role: "assistant",
                  content: "Error: " + payload.error,
                  author: "Skynet",
                  source: "local",
                  timestamp: Date.now()
                }
              ]);
            }
          } catch (_) {}
        }
      }
    } catch (err: any) {
      if (err?.name === "AbortError") {
        setThinkingStatus(null);
      } else {
        // Safari/iOS/ngrok often drops long SSE streams while Skynet finishes in the background.
        const recovered = await recoverFromStreamDrop(sentAt);
        if (!recovered) {
          setThinkingStatus(null);
          setMessages((prev) => [
            ...prev,
            {
              role: "assistant",
              content: "Error: " + (err?.message || "Network request failed"),
              author: "Skynet",
              source: "local",
              timestamp: Date.now()
            }
          ]);
        }
      }
    } finally {
      abortControllerRef.current = null;
      setIsStreaming(false);
      setIsRecovering(false);
      setThinkingStatus(null);
      setActivePrompt(null);
      loadHistory(false);
    }
  };

  return {
    messages,
    isStreaming,
    isRecovering,
    thinkingStatus,
    activitySteps,
    activePrompt,
    sendMessage,
    stopStreaming,
    answerPrompt
  };
}
