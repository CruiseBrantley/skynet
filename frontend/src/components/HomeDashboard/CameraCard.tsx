import React, { useState, useRef, useEffect, useCallback } from "react";
import styles from "./HomeDashboard.module.css";

interface CameraCardProps {
  entityId: string;
  name: string;
  area?: string | null;
  lastMotion?: string | null;
  autoStart?: boolean;
}

function formatRelativeTime(iso?: string | null): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export const CameraCard: React.FC<CameraCardProps> = ({ entityId, name, area, lastMotion, autoStart = false }) => {
  const [status, setStatus] = useState<"idle" | "connecting" | "live" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [muted, setMuted] = useState(true);
  const [videoRatio, setVideoRatio] = useState<number | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamIdRef = useRef<string | null>(null);

  const stopStream = useCallback((useBeacon = false) => {
    if (streamIdRef.current) {
      const sid = streamIdRef.current;
      streamIdRef.current = null;
      const stopUrl = `/api/chat/home/camera/stop?streamId=${encodeURIComponent(sid)}`;
      if (useBeacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
        navigator.sendBeacon(stopUrl);
      } else {
        fetch(stopUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ streamId: sid })
        }).catch(() => {});
      }
    }
    if (pcRef.current) {
      try {
        pcRef.current.ontrack = null;
        pcRef.current.onconnectionstatechange = null;
        pcRef.current.close();
      } catch {
        // ignore close errors
      }
      pcRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setStatus("idle");
    setErrorMsg(null);
    setVideoRatio(null);
  }, []);

  const startStream = useCallback(async () => {
    stopStream();
    setStatus("connecting");
    setErrorMsg(null);

    try {
      const cfgRes = await fetch(`/api/chat/home/camera/config/${encodeURIComponent(entityId)}`, {
        credentials: "include"
      });
      const cfgData = await cfgRes.json();
      if (!cfgRes.ok || !cfgData.ok) {
        throw new Error(cfgData.error || "Failed to load camera WebRTC config");
      }

      const iceServers = cfgData.config?.configuration?.iceServers || [
        { urls: ["stun:stun.home-assistant.io:3478"] }
      ];
      const dataChannelName = cfgData.config?.dataChannel || "dataSendChannel";

      const pc = new RTCPeerConnection({ iceServers });
      pcRef.current = pc;

      const remoteStream = new MediaStream();
      pc.ontrack = (event) => {
        if (event.streams && event.streams[0]) {
          if (videoRef.current) {
            videoRef.current.srcObject = event.streams[0];
          }
        } else {
          remoteStream.addTrack(event.track);
          if (videoRef.current && videoRef.current.srcObject !== remoteStream) {
            videoRef.current.srcObject = remoteStream;
          }
        }
        setStatus("live");
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") {
          setStatus("error");
          setErrorMsg("Stream failed");
        }
      };

      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.addTransceiver("video", { direction: "recvonly" });
      if (dataChannelName) {
        pc.createDataChannel(dataChannelName);
      }

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      // Wait briefly for ICE gathering so Nest SDM gets complete candidates in the SDP offer
      await new Promise<void>((resolve) => {
        if (pc.iceGatheringState === "complete") return resolve();
        const timer = window.setTimeout(resolve, 1200);
        pc.onicegatheringstatechange = () => {
          if (pc.iceGatheringState === "complete") {
            window.clearTimeout(timer);
            resolve();
          }
        };
      });

      const localSdp = pc.localDescription?.sdp || offer.sdp;
      const offerRes = await fetch("/api/chat/home/camera/offer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ entity_id: entityId, offer: localSdp })
      });
      const offerData = await offerRes.json();
      if (!offerRes.ok || !offerData.ok || !offerData.answer) {
        throw new Error(offerData.error || "Camera did not return WebRTC answer");
      }

      if (pcRef.current !== pc) return; // stopped while connecting
      if (offerData.streamId) streamIdRef.current = offerData.streamId;

      await pc.setRemoteDescription({ type: "answer", sdp: offerData.answer });

      if (Array.isArray(offerData.candidates)) {
        for (const c of offerData.candidates) {
          try {
            await pc.addIceCandidate(typeof c === "string" ? { candidate: c, sdpMid: "0" } : c);
          } catch {
            // ignore optional candidate errors
          }
        }
      }
    } catch (err) {
      stopStream();
      setStatus("error");
      setErrorMsg(err instanceof Error ? err.message : "Stream failed");
    }
  }, [entityId, stopStream]);

  useEffect(() => {
    if (autoStart) {
      startStream();
    } else {
      stopStream();
    }
    return () => stopStream(true);
  }, [autoStart, startStream, stopStream]);

  // Keep server-side 45s battery watchdog alive while actively viewing; stop immediately on tab hide/close
  useEffect(() => {
    if (status !== "live" && status !== "connecting") return;
    const heartbeat = window.setInterval(() => {
      const sid = streamIdRef.current;
      if (!sid) return;
      fetch("/api/chat/home/camera/keepalive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ streamId: sid })
      }).catch(() => {});
    }, 20000);

    const handleVisibility = () => {
      if (document.hidden) stopStream(true);
    };
    const handleUnload = () => stopStream(true);

    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handleUnload);
    window.addEventListener("beforeunload", handleUnload);
    return () => {
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handleUnload);
      window.removeEventListener("beforeunload", handleUnload);
    };
  }, [status, stopStream]);

  const motionLabel = formatRelativeTime(lastMotion);

  const handleFullscreen = () => {
    const v = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
    if (!v) return;
    if (v.requestFullscreen) v.requestFullscreen().catch(() => {});
    else if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
  };

  const handleVideoMetrics = () => {
    const v = videoRef.current;
    if (v && v.videoWidth > 0 && v.videoHeight > 0) {
      setVideoRatio(v.videoWidth / v.videoHeight);
    }
  };

  const isPortrait = videoRatio !== null && videoRatio < 0.95;

  return (
    <div className={styles.cameraCard}>
      <div
        className={styles.cameraViewport + (isPortrait ? " " + styles.cameraViewportPortrait : "")}
        style={videoRatio ? { aspectRatio: String(videoRatio) } : undefined}
      >
        <video
          ref={videoRef}
          className={styles.cameraVideo}
          autoPlay
          playsInline
          muted={muted}
          onLoadedMetadata={handleVideoMetrics}
          onResize={handleVideoMetrics}
          style={{ display: status === "live" || status === "connecting" ? "block" : "none" }}
        />

        {status === "idle" && (
          <button type="button" className={styles.cameraOverlayBtn} onClick={startStream}>
            <span className={styles.cameraPlayIcon}>▶</span>
            <span>Tap to Stream</span>
          </button>
        )}

        {status === "connecting" && (
          <div className={styles.cameraStatusOverlay}>Connecting live feed...</div>
        )}

        {status === "error" && (
          <button type="button" className={styles.cameraOverlayBtn} onClick={startStream}>
            <span className={styles.cameraErrText}>{errorMsg || "Stream error"}</span>
            <span>Tap to Retry</span>
          </button>
        )}

        {status === "live" && <span className={styles.liveBadge}>● LIVE</span>}
      </div>

      <div className={styles.cameraFooter}>
        <div className={styles.cameraMeta}>
          <span className={styles.cameraTitle}>{name}</span>
          <span className={styles.cameraArea}>
            {[area, motionLabel ? `Motion ${motionLabel}` : null].filter(Boolean).join(" · ") || "Ready"}
          </span>
        </div>
        <div className={styles.cameraControls}>
          {status === "live" && (
            <>
              <button
                type="button"
                className={styles.camCtrlBtn}
                onClick={() => setMuted((m) => !m)}
                title={muted ? "Unmute" : "Mute"}
              >
                {muted ? "🔇" : "🔊"}
              </button>
              <button type="button" className={styles.camCtrlBtn} onClick={handleFullscreen} title="Fullscreen">
                ⛶
              </button>
              <button type="button" className={styles.camCtrlBtn} onClick={() => stopStream()} title="Stop stream">
                ⏹
              </button>
            </>
          )}
          {status === "connecting" && (
            <button type="button" className={styles.camCtrlBtn} onClick={() => stopStream()}>
              Cancel
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
