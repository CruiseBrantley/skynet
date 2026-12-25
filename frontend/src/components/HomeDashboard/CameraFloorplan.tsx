import React, { useState, useEffect, useRef, useCallback } from "react";
import styles from "./HomeDashboard.module.css";
import { CameraCard } from "./CameraCard";

export interface FloorplanCamera {
  entity_id: string;
  name: string;
  area?: string | null;
  last_motion?: string | null;
}

interface PinPos {
  x: number;
  y: number;
  angle: number;
}

interface CameraFloorplanProps {
  cameras: FloorplanCamera[];
  canEditPins?: boolean;
}

const SVG_W = 720;
const SVG_H = 800;
const FOV_RADIUS = 104;
const FOV_HALF_SPREAD_DEG = 38;

const FALLBACK_PINS: Record<string, PinPos> = {
  "camera.outside_backyard_camera": { x: 73, y: 15, angle: 235 },
  "camera.living_room_living_room_camera": { x: 49, y: 34, angle: 135 },
  "camera.kitchen_kitchen_poopcam": { x: 73, y: 37, angle: 180 },
  "camera.office_office_outside_camera": { x: 88, y: 76, angle: 120 },
  "camera.outside_gate_camera": { x: 10, y: 55, angle: 270 },
  "camera.garage_garage_inside_camera": { x: 32, y: 69, angle: 135 },
  "camera.entryway_entryway_doorbell": { x: 51, y: 75, angle: 90 }
};

function shortCameraLabel(name: string): string {
  return name
    .replace(/\bcamera\b/gi, "")
    .replace(/\bentryway\b/gi, "")
    .replace(/\s+/g, " ")
    .trim() || name;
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
  return `${Math.floor(diffHr / 24)}d ago`;
}

function isRecentMotion(iso?: string | null): boolean {
  if (!iso) return false;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts < 30 * 60 * 1000;
}

function buildFovPath(cx: number, cy: number, angleDeg: number, radius = FOV_RADIUS, halfSpread = FOV_HALF_SPREAD_DEG): string {
  const startRad = ((angleDeg - halfSpread) * Math.PI) / 180;
  const endRad = ((angleDeg + halfSpread) * Math.PI) / 180;
  const x1 = cx + radius * Math.cos(startRad);
  const y1 = cy + radius * Math.sin(startRad);
  const x2 = cx + radius * Math.cos(endRad);
  const y2 = cy + radius * Math.sin(endRad);
  return `M ${cx.toFixed(1)} ${cy.toFixed(1)} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius} ${radius} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
}

export const CameraFloorplan: React.FC<CameraFloorplanProps> = ({ cameras, canEditPins = false }) => {
  const [pins, setPins] = useState<Record<string, PinPos>>(FALLBACK_PINS);
  const [editMode, setEditMode] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [activeCamId, setActiveCamId] = useState<string | null>(null);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const pressedOutsideRef = useRef(false);
  const pinsRef = useRef<Record<string, PinPos>>(pins);
  pinsRef.current = pins;

  useEffect(() => {
    let cancelled = false;
    fetch("/api/chat/home/camera-pins", { credentials: "include" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.ok && data.pins && typeof data.pins === "object") {
          setPins((prev) => {
            const merged: Record<string, PinPos> = { ...prev };
            for (const [k, v] of Object.entries(data.pins as Record<string, Partial<PinPos>>)) {
              if (typeof v?.x === "number" && typeof v?.y === "number") {
                merged[k] = {
                  x: v.x,
                  y: v.y,
                  angle: typeof v.angle === "number" ? v.angle : (prev[k]?.angle ?? 90)
                };
              }
            }
            return merged;
          });
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const persistPins = useCallback(async (nextPins: Record<string, PinPos>) => {
    setSaveNote("Saving...");
    try {
      const res = await fetch("/api/chat/home/camera-pins", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ pins: nextPins })
      });
      if (res.ok) {
        setSaveNote("Saved ✓");
        window.setTimeout(() => setSaveNote((cur) => (cur === "Saved ✓" ? null : cur)), 2000);
      } else {
        setSaveNote("Save failed");
      }
    } catch {
      setSaveNote("Save failed");
    }
  }, []);

  const activeCamera = activeCamId ? cameras.find((c) => c.entity_id === activeCamId) || null : null;

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (activeCamera) {
      if (!dlg.open) dlg.showModal();
    } else if (dlg.open) {
      dlg.close();
    }
  }, [activeCamera]);

  const getPinPosition = (entityId: string, index: number): PinPos => {
    if (pins[entityId]) return pins[entityId];
    return {
      x: 16 + ((index * 14) % 68),
      y: 16 + Math.floor((index * 14) / 68) * 14,
      angle: 90
    };
  };

  const clientToPercent = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    const x = Math.min(98, Math.max(2, ((clientX - rect.left) / rect.width) * 100));
    const y = Math.min(98, Math.max(2, ((clientY - rect.top) / rect.height) * 100));
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
  };

  const clientToAngle = (entityId: string, index: number, clientX: number, clientY: number): number | null => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    const pos = getPinPosition(entityId, index);
    const pinPxX = rect.left + (pos.x / 100) * rect.width;
    const pinPxY = rect.top + (pos.y / 100) * rect.height;
    const deg = (Math.atan2(clientY - pinPxY, clientX - pinPxX) * 180) / Math.PI;
    return Math.round(((deg % 360) + 360) % 360);
  };

  const handlePinPointerDown = (entityId: string, index: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (!editMode) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDraggingId(entityId);
    const pos = clientToPercent(e.clientX, e.clientY);
    if (pos) {
      const curAngle = getPinPosition(entityId, index).angle;
      setPins((prev) => ({ ...prev, [entityId]: { ...pos, angle: curAngle } }));
    }
  };

  const handlePinPointerMove = (entityId: string, index: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (!editMode || draggingId !== entityId) return;
    e.preventDefault();
    const pos = clientToPercent(e.clientX, e.clientY);
    if (pos) {
      const curAngle = getPinPosition(entityId, index).angle;
      setPins((prev) => ({ ...prev, [entityId]: { ...pos, angle: curAngle } }));
    }
  };

  const handlePinPointerUp = (entityId: string, e: React.PointerEvent<HTMLButtonElement>) => {
    if (!editMode || draggingId !== entityId) return;
    e.preventDefault();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore if capture already released
    }
    setDraggingId(null);
    persistPins(pinsRef.current);
  };

  const handleRotatePointerDown = (entityId: string, index: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (!editMode) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    setRotatingId(entityId);
    const angle = clientToAngle(entityId, index, e.clientX, e.clientY);
    if (angle !== null) {
      const cur = getPinPosition(entityId, index);
      setPins((prev) => ({ ...prev, [entityId]: { x: cur.x, y: cur.y, angle } }));
    }
  };

  const handleRotatePointerMove = (entityId: string, index: number, e: React.PointerEvent<HTMLButtonElement>) => {
    if (!editMode || rotatingId !== entityId) return;
    e.preventDefault();
    e.stopPropagation();
    const angle = clientToAngle(entityId, index, e.clientX, e.clientY);
    if (angle !== null) {
      const cur = getPinPosition(entityId, index);
      setPins((prev) => ({ ...prev, [entityId]: { x: cur.x, y: cur.y, angle } }));
    }
  };

  const handleRotatePointerUp = (entityId: string, e: React.PointerEvent<HTMLButtonElement>) => {
    if (!editMode || rotatingId !== entityId) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    setRotatingId(null);
    persistPins(pinsRef.current);
  };

  const handleResetDefaults = () => {
    setPins({ ...FALLBACK_PINS });
    persistPins({ ...FALLBACK_PINS });
  };

  const isOutsideDialog = (e: React.PointerEvent<HTMLDialogElement>): boolean => {
    const dlg = dialogRef.current;
    if (!dlg) return false;
    const r = dlg.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };

  return (
    <div className={styles.floorplanWrap}>
      <div className={styles.floorplanHeader}>
        <span className={styles.floorplanHint}>
          {editMode
            ? "Drag pins to move · drag the small aim dot to rotate each camera's FOV cone."
            : "Tap any camera on the floor plan to open its live WebRTC stream."}
        </span>
        <div className={styles.floorplanActions}>
          {saveNote && <span className={styles.floorplanSaveNote}>{saveNote}</span>}
          {canEditPins && editMode && (
            <button type="button" className={styles.floorplanResetBtn} onClick={handleResetDefaults}>
              Reset
            </button>
          )}
          {canEditPins && (
            <button
              type="button"
              className={styles.floorplanEditBtn + (editMode ? " " + styles.floorplanEditBtnActive : "")}
              onClick={() => setEditMode((v) => !v)}
            >
              {editMode ? "✓ Done Positioning" : "📍 Edit Positions"}
            </button>
          )}
        </div>
      </div>

      <div ref={stageRef} className={styles.floorplanStage + (editMode ? " " + styles.floorplanStageEditing : "")}>
        <img
          src="/home-floorplan.svg"
          alt="Home floor plan with camera locations"
          className={styles.floorplanImg}
          draggable={false}
        />

        {/* Directional Field-of-View Cones Layer */}
        <svg
          className={styles.floorplanFovOverlay}
          viewBox={`0 0 ${SVG_W} ${SVG_H}`}
          aria-hidden="true"
        >
          <defs>
            {cameras.map((cam, idx) => {
              const pos = getPinPosition(cam.entity_id, idx);
              const cx = (pos.x / 100) * SVG_W;
              const cy = (pos.y / 100) * SVG_H;
              const recent = isRecentMotion(cam.last_motion);
              const isHighlighted = hoveredId === cam.entity_id || draggingId === cam.entity_id || rotatingId === cam.entity_id;
              const rgb = recent ? "251, 188, 4" : "75, 144, 255";
              const startAlpha = isHighlighted ? 0.42 : 0.24;
              const midAlpha = isHighlighted ? 0.18 : 0.09;
              return (
                <radialGradient
                  key={`grad-${cam.entity_id}`}
                  id={`fov-grad-${idx}`}
                  gradientUnits="userSpaceOnUse"
                  cx={cx}
                  cy={cy}
                  r={FOV_RADIUS}
                >
                  <stop offset="0%" stopColor={`rgba(${rgb}, ${startAlpha})`} />
                  <stop offset="62%" stopColor={`rgba(${rgb}, ${midAlpha})`} />
                  <stop offset="100%" stopColor={`rgba(${rgb}, 0)`} />
                </radialGradient>
              );
            })}
          </defs>
          {cameras.map((cam, idx) => {
            const pos = getPinPosition(cam.entity_id, idx);
            const cx = (pos.x / 100) * SVG_W;
            const cy = (pos.y / 100) * SVG_H;
            const recent = isRecentMotion(cam.last_motion);
            const isHighlighted = hoveredId === cam.entity_id || draggingId === cam.entity_id || rotatingId === cam.entity_id;
            const strokeColor = recent
              ? `rgba(251, 188, 4, ${isHighlighted ? 0.55 : 0.24})`
              : `rgba(138, 180, 248, ${isHighlighted ? 0.52 : 0.22})`;
            return (
              <path
                key={`fov-${cam.entity_id}`}
                d={buildFovPath(cx, cy, pos.angle)}
                fill={`url(#fov-grad-${idx})`}
                stroke={strokeColor}
                strokeWidth={isHighlighted ? 1.5 : 1}
              />
            );
          })}
        </svg>

        {cameras.map((cam, idx) => {
          const pos = getPinPosition(cam.entity_id, idx);
          const recent = isRecentMotion(cam.last_motion);
          const motionRel = formatRelativeTime(cam.last_motion);
          const isDoorbell = /doorbell/i.test(cam.name) || /doorbell/i.test(cam.entity_id);
          const isDragging = draggingId === cam.entity_id;
          const isRotating = rotatingId === cam.entity_id;
          const label = shortCameraLabel(cam.name);
          const rad = (pos.angle * Math.PI) / 180;
          const handleOffsetX = Math.cos(rad) * 34;
          const handleOffsetY = Math.sin(rad) * 34;

          return (
            <React.Fragment key={cam.entity_id}>
              <button
                type="button"
                className={
                  styles.cameraPin +
                  (recent ? " " + styles.cameraPinMotion : "") +
                  (editMode ? " " + styles.cameraPinEditable : "") +
                  (isDragging ? " " + styles.cameraPinDragging : "")
                }
                style={{ left: `${pos.x}%`, top: `${pos.y}%` }}
                title={
                  editMode
                    ? `Drag to move ${cam.name}`
                    : `${cam.name}${motionRel ? ` · Last motion ${motionRel}` : ""}`
                }
                aria-label={editMode ? `Move ${cam.name}` : `Open live feed for ${cam.name}`}
                onMouseEnter={() => setHoveredId(cam.entity_id)}
                onMouseLeave={() => setHoveredId((cur) => (cur === cam.entity_id ? null : cur))}
                onPointerDown={(e) => handlePinPointerDown(cam.entity_id, idx, e)}
                onPointerMove={(e) => handlePinPointerMove(cam.entity_id, idx, e)}
                onPointerUp={(e) => handlePinPointerUp(cam.entity_id, e)}
                onClick={() => {
                  if (!editMode) setActiveCamId(cam.entity_id);
                }}
              >
                <span className={styles.cameraPinDot}>
                  {recent && <span className={styles.cameraPinPulse} aria-hidden="true" />}
                  {isDoorbell ? (
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="6" y="2.5" width="12" height="19" rx="4" />
                      <circle cx="12" cy="9" r="2.2" />
                      <circle cx="12" cy="16.5" r="1.4" fill="currentColor" />
                    </svg>
                  ) : (
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M14.5 7.5H5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h9.5a2 2 0 0 0 2-2v-5a2 2 0 0 0-2-2Z" />
                      <path d="m16.5 11 4.5-2.5v7L16.5 13" />
                    </svg>
                  )}
                </span>
                <span className={styles.cameraPinLabel}>
                  {label}
                  {motionRel && recent && <span className={styles.cameraPinMotionDot} title={`Motion ${motionRel}`} />}
                </span>
              </button>

              {editMode && (
                <button
                  type="button"
                  className={styles.cameraRotateHandle + (isRotating ? " " + styles.cameraRotateHandleActive : "")}
                  style={{
                    left: `calc(${pos.x}% + ${handleOffsetX.toFixed(1)}px)`,
                    top: `calc(${pos.y}% + ${handleOffsetY.toFixed(1)}px)`
                  }}
                  title={`Drag to rotate ${cam.name} view direction`}
                  aria-label={`Rotate ${cam.name} field of view`}
                  onPointerDown={(e) => handleRotatePointerDown(cam.entity_id, idx, e)}
                  onPointerMove={(e) => handleRotatePointerMove(cam.entity_id, idx, e)}
                  onPointerUp={(e) => handleRotatePointerUp(cam.entity_id, e)}
                />
              )}
            </React.Fragment>
          );
        })}
      </div>

      <dialog
        ref={dialogRef}
        className={styles.cameraLightbox}
        aria-labelledby="camera-lightbox-title"
        {...({ closedby: "any" } as Record<string, string>)}
        onClose={() => setActiveCamId(null)}
        onPointerDown={(e) => {
          pressedOutsideRef.current = isOutsideDialog(e);
        }}
        onPointerUp={(e) => {
          if (pressedOutsideRef.current && isOutsideDialog(e)) {
            dialogRef.current?.close();
          }
          pressedOutsideRef.current = false;
        }}
      >
        {activeCamera && (
          <div className={styles.cameraLightboxInner}>
            <div className={styles.cameraLightboxHeader}>
              <div>
                <h1 id="camera-lightbox-title" className={styles.modalTitle}>
                  {activeCamera.name}
                </h1>
                {activeCamera.last_motion && (
                  <p className={styles.modalSubtitle}>
                    Last motion {formatRelativeTime(activeCamera.last_motion)}
                  </p>
                )}
              </div>
              <button
                type="button"
                className={styles.modalCloseBtn}
                aria-label="Close camera stream"
                autoFocus
                onClick={() => dialogRef.current?.close()}
              >
                ×
              </button>
            </div>
            <CameraCard
              key={activeCamera.entity_id}
              entityId={activeCamera.entity_id}
              name={activeCamera.name}
              area={activeCamera.area}
              lastMotion={activeCamera.last_motion}
              autoStart={true}
            />
          </div>
        )}
      </dialog>
    </div>
  );
};
