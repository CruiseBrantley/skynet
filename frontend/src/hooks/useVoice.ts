import { useState, useRef, useCallback, useEffect } from "react";

function stripMarkdownForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " code block omitted. ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_~`#>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1500);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error("Failed to read audio"));
    reader.readAsDataURL(blob);
  });
}

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  for (const mime of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return "";
}

export function useVoice() {
  const [voiceEnabled, setVoiceEnabled] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("skynet_voice_mode") === "1";
    } catch {
      return false;
    }
  });
  const [isListening, setIsListening] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [micError, setMicError] = useState<string | null>(null);

  const micSupported = Boolean(
    typeof navigator !== "undefined" &&
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined"
  );

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const silenceRafRef = useRef<number | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  // Unlock browser audio playback on first user gesture (important for iOS Safari & Tesla browser)
  const unlockAudio = useCallback(() => {
    try {
      if (!audioRef.current) {
        audioRef.current = new Audio();
      }
      const el = audioRef.current;
      if (el.paused && !el.src) {
        el.src = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
        el.play().then(() => el.pause()).catch(() => {});
      }
    } catch {
      // ignore
    }
  }, []);

  const stopSpeaking = useCallback(() => {
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    if (audioRef.current) {
      try {
        audioRef.current.pause();
        audioRef.current.currentTime = 0;
      } catch {
        // ignore
      }
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    setSpeakingId(null);
  }, []);

  const speak = useCallback(async (text: string, id: string = "auto") => {
    const clean = stripMarkdownForSpeech(text);
    if (!clean) return;

    stopSpeaking();
    setSpeakingId(id);

    // 1. Try Skynet's local neural Piper TTS endpoint first
    const controller = new AbortController();
    ttsAbortRef.current = controller;
    try {
      const res = await fetch("/api/chat/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: clean }),
        signal: controller.signal
      });
      if (res.ok) {
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        audioUrlRef.current = url;
        if (!audioRef.current) audioRef.current = new Audio();
        const audio = audioRef.current;
        audio.src = url;
        audio.onended = () => {
          setSpeakingId(null);
          if (audioUrlRef.current === url) {
            URL.revokeObjectURL(url);
            audioUrlRef.current = null;
          }
        };
        audio.onerror = () => {
          setSpeakingId(null);
        };
        await audio.play();
        return;
      }
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
    }

    // 2. Fallback: native browser Web Speech Synthesis
    if (typeof window !== "undefined" && window.speechSynthesis) {
      try {
        const utter = new SpeechSynthesisUtterance(clean);
        utter.rate = 1.05;
        utter.onend = () => setSpeakingId(null);
        utter.onerror = () => setSpeakingId(null);
        window.speechSynthesis.speak(utter);
        return;
      } catch {
        // ignore
      }
    }
    setSpeakingId(null);
  }, [stopSpeaking]);

  const toggleVoiceMode = useCallback(() => {
    unlockAudio();
    setVoiceEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("skynet_voice_mode", next ? "1" : "0");
      } catch {
        // ignore
      }
      if (!next) stopSpeaking();
      return next;
    });
  }, [stopSpeaking, unlockAudio]);

  const cleanupRecorderResources = useCallback(() => {
    if (silenceRafRef.current !== null) {
      window.cancelAnimationFrame(silenceRafRef.current);
      silenceRafRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
  }, []);

  const stopListening = useCallback(() => {
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      try {
        recorderRef.current.stop();
      } catch {
        // ignore
      }
    } else {
      cleanupRecorderResources();
      setIsListening(false);
    }
  }, [cleanupRecorderResources]);

  const toggleListening = useCallback(
    async (onTranscript: (text: string) => void) => {
      setMicError(null);
      if (isListening) {
        stopListening();
        return;
      }
      if (isTranscribing) return;

      if (!micSupported) {
        setMicError("Microphone recording is not supported in this browser.");
        return;
      }

      unlockAudio();
      stopSpeaking();

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        streamRef.current = stream;

        const mimeType = pickRecorderMimeType();
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        const chunks: Blob[] = [];

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };

        recorder.onstop = async () => {
          cleanupRecorderResources();
          setIsListening(false);
          recorderRef.current = null;

          if (chunks.length === 0) return;
          const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
          if (blob.size < 400) return;

          setIsTranscribing(true);
          try {
            const dataUrl = await blobToDataUrl(blob);
            const res = await fetch("/api/chat/stt", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ audio: dataUrl })
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
              setMicError(data.error || "Transcription failed.");
              return;
            }
            const transcript = String(data.text || "").trim();
            if (!transcript) {
              setMicError("No speech detected.");
              return;
            }
            onTranscript(transcript);
          } catch {
            setMicError("Could not reach transcription server.");
          } finally {
            setIsTranscribing(false);
          }
        };

        recorderRef.current = recorder;
        recorder.start();
        setIsListening(true);

        // In hands-free Voice Mode, auto-stop after 3.0s of silence once sustained speech is detected
        if (voiceEnabled && typeof AudioContext !== "undefined") {
          try {
            const ctx = new AudioContext();
            audioCtxRef.current = ctx;
            const source = ctx.createMediaStreamSource(stream);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 512;
            source.connect(analyser);

            const dataArr = new Uint8Array(analyser.frequencyBinCount);
            let heardSpeech = false;
            let speechStart = 0;
            let silenceStart = 0;
            const startedAt = Date.now();

            const checkVolume = () => {
              if (!recorderRef.current || recorderRef.current.state !== "recording") return;
              const now = Date.now();
              // Ignore first 500ms so mic-button tap noise doesn't count as speech
              if (now - startedAt < 500) {
                silenceRafRef.current = window.requestAnimationFrame(checkVolume);
                return;
              }

              analyser.getByteTimeDomainData(dataArr);
              let sumSq = 0;
              for (let i = 0; i < dataArr.length; i++) {
                const v = (dataArr[i] - 128) / 128;
                sumSq += v * v;
              }
              const rms = Math.sqrt(sumSq / dataArr.length);

              if (rms > 0.03) {
                if (!speechStart) speechStart = now;
                // Require ~250ms of sustained speech before arming silence auto-stop
                if (now - speechStart >= 250) {
                  heardSpeech = true;
                }
                silenceStart = 0;
              } else {
                speechStart = 0;
                if (heardSpeech) {
                  if (!silenceStart) silenceStart = now;
                  if (now - silenceStart > 3000) {
                    stopListening();
                    return;
                  }
                } else if (now - startedAt > 20000) {
                  stopListening();
                  return;
                }
              }
              silenceRafRef.current = window.requestAnimationFrame(checkVolume);
            };
            silenceRafRef.current = window.requestAnimationFrame(checkVolume);
          } catch {
            // Manual tap-to-stop still works if AudioContext fails
          }
        }
      } catch (err) {
        cleanupRecorderResources();
        setIsListening(false);
        const name = (err as Error)?.name || "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          setMicError("Microphone permission denied.");
        } else if (name === "NotFoundError") {
          setMicError("No microphone found on this device.");
        } else {
          setMicError("Could not access microphone.");
        }
      }
    },
    [cleanupRecorderResources, isListening, isTranscribing, micSupported, stopListening, stopSpeaking, unlockAudio, voiceEnabled]
  );

  useEffect(() => {
    return () => {
      cleanupRecorderResources();
      stopSpeaking();
    };
  }, [cleanupRecorderResources, stopSpeaking]);

  return {
    voiceEnabled,
    toggleVoiceMode,
    isListening,
    isTranscribing,
    micSupported,
    micError,
    toggleListening,
    stopListening,
    speakingId,
    speak,
    stopSpeaking
  };
}
