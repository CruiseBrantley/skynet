import React, { useState, useEffect } from "react";
import styles from "./HomeDashboard.module.css";

export interface ModalHomeEntity {
  entity_id: string;
  domain: string;
  area?: string | null;
  name: string;
  state: string;
  brightness_pct: number | null;
  supports_brightness?: boolean;
  supports_color_temp?: boolean;
  supports_color?: boolean;
  color_temp_kelvin?: number | null;
  min_kelvin?: number;
  max_kelvin?: number;
  rgb_color?: number[] | null;
  media_title: string | null;
  media_artist?: string | null;
  app_name: string | null;
  source?: string | null;
  source_list?: string[] | null;
  is_volume_muted?: boolean | null;
  volume_pct: number | null;
  percentage: number | null;
  percentage_step?: number | null;
  battery_pct: number | null;
}

interface DeviceControlModalProps {
  entity: ModalHomeEntity;
  busy: boolean;
  childSegments?: ModalHomeEntity[];
  onCallService: (domain: string, service: string, entityId: string, serviceData?: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}

const COLOR_PRESETS: { label: string; rgb: [number, number, number]; hex: string }[] = [
  { label: "Warm", rgb: [255, 197, 143], hex: "#ffc58f" },
  { label: "Daylight", rgb: [255, 244, 229], hex: "#fff4e5" },
  { label: "Cool", rgb: [201, 226, 255], hex: "#c9e2ff" },
  { label: "Red", rgb: [255, 70, 70], hex: "#ff4646" },
  { label: "Orange", rgb: [255, 145, 40], hex: "#ff9128" },
  { label: "Green", rgb: [60, 220, 120], hex: "#3cdc78" },
  { label: "Cyan", rgb: [60, 210, 255], hex: "#3cd2ff" },
  { label: "Blue", rgb: [75, 130, 255], hex: "#4b82ff" },
  { label: "Purple", rgb: [180, 90, 255], hex: "#b45aff" }
];

export const DeviceControlModal: React.FC<DeviceControlModalProps> = ({
  entity,
  busy,
  childSegments = [],
  onCallService,
  onClose
}) => {
  const [localBrightness, setLocalBrightness] = useState<number>(entity.brightness_pct ?? 100);
  const [localKelvin, setLocalKelvin] = useState<number>(entity.color_temp_kelvin ?? 3500);
  const [localVolume, setLocalVolume] = useState<number>(entity.volume_pct ?? 30);

  useEffect(() => {
    if (entity.brightness_pct !== null) setLocalBrightness(entity.brightness_pct);
  }, [entity.brightness_pct]);

  useEffect(() => {
    if (entity.color_temp_kelvin !== null && entity.color_temp_kelvin !== undefined) {
      setLocalKelvin(entity.color_temp_kelvin);
    }
  }, [entity.color_temp_kelvin]);

  useEffect(() => {
    if (entity.volume_pct !== null) setLocalVolume(entity.volume_pct);
  }, [entity.volume_pct]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const fanSteps =
    entity.percentage_step && entity.percentage_step >= 20 && entity.percentage_step <= 50
      ? Array.from({ length: Math.round(100 / entity.percentage_step) }, (_, idx) =>
          Math.min(100, (idx + 1) * entity.percentage_step!)
        )
      : [25, 50, 75, 100];

  const isOn = entity.state === "on" || entity.state === "playing" || entity.state === "cleaning";

  return (
    <div className={styles.modalBackdrop} onClick={onClose} role="dialog" aria-modal="true" aria-label={entity.name}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <div>
            <h2 className={styles.modalTitle}>{entity.name}</h2>
            <p className={styles.modalSubtitle}>
              {[entity.area, busy ? "Updating..." : entity.state].filter(Boolean).join(" · ")}
            </p>
          </div>
          <button type="button" className={styles.modalCloseBtn} onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        {/* MEDIA PLAYER CONTROLS */}
        {entity.domain === "media_player" && (
          <div className={styles.modalBody}>
            {(entity.media_title || entity.app_name) && (
              <div className={styles.nowPlayingBox}>
                {entity.media_title && <div className={styles.nowPlayingTitle}>{entity.media_title}</div>}
                <div className={styles.nowPlayingSub}>
                  {[entity.media_artist, entity.app_name].filter(Boolean).join(" · ")}
                </div>
              </div>
            )}

            <div className={styles.modalBtnRow}>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() => onCallService("media_player", "media_previous_track", entity.entity_id)}
                title="Previous"
              >
                ⏮ Prev
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn + " " + styles.modalPrimaryBtn}
                onClick={() =>
                  onCallService(
                    "media_player",
                    entity.state === "playing" ? "media_pause" : "media_play",
                    entity.entity_id
                  )
                }
              >
                {entity.state === "playing" ? "⏸ Pause" : "▶ Play"}
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() => onCallService("media_player", "media_next_track", entity.entity_id)}
                title="Next"
              >
                Next ⏭
              </button>
            </div>

            <div className={styles.modalBtnRow}>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() => onCallService("media_player", "turn_on", entity.entity_id)}
              >
                ⏻ Turn On
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() => onCallService("media_player", "turn_off", entity.entity_id)}
              >
                ⏹ Turn Off
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() =>
                  onCallService("media_player", "volume_mute", entity.entity_id, {
                    is_volume_muted: !entity.is_volume_muted
                  })
                }
              >
                {entity.is_volume_muted ? "🔊 Unmute" : "🔇 Mute"}
              </button>
            </div>

            <div className={styles.modalControlGroup}>
              <div className={styles.modalLabelRow}>
                <span>Volume</span>
                <span>{localVolume}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={localVolume}
                className={styles.rangeSlider}
                onChange={(e) => setLocalVolume(Number(e.target.value))}
                onMouseUp={(e) =>
                  onCallService("media_player", "volume_set", entity.entity_id, {
                    volume_level: Number((Number((e.target as HTMLInputElement).value) / 100).toFixed(2))
                  })
                }
                onTouchEnd={(e) =>
                  onCallService("media_player", "volume_set", entity.entity_id, {
                    volume_level: Number((Number((e.target as HTMLInputElement).value) / 100).toFixed(2))
                  })
                }
              />
            </div>

            {entity.source_list && entity.source_list.length > 0 && (
              <div className={styles.modalControlGroup}>
                <div className={styles.modalLabelRow}>
                  <span>Source</span>
                  <span>{entity.source || "—"}</span>
                </div>
                <div className={styles.modalPillWrap}>
                  {entity.source_list.map((src) => (
                    <button
                      key={src}
                      type="button"
                      disabled={busy}
                      className={styles.stepPill + (entity.source === src ? " " + styles.stepPillActive : "")}
                      onClick={() => onCallService("media_player", "select_source", entity.entity_id, { source: src })}
                    >
                      {src}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* VACUUM CONTROLS */}
        {entity.domain === "vacuum" && (
          <div className={styles.modalBody}>
            {entity.battery_pct !== null && (
              <div className={styles.modalLabelRow}>
                <span>Battery</span>
                <span>🔋 {entity.battery_pct}%</span>
              </div>
            )}
            <div className={styles.modalBtnRow}>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn + " " + styles.modalPrimaryBtn}
                onClick={() => onCallService("vacuum", "start", entity.entity_id)}
              >
                ▶ Start Clean
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() => onCallService("vacuum", "pause", entity.entity_id)}
              >
                ⏸ Pause
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() => onCallService("vacuum", "return_to_base", entity.entity_id)}
              >
                🏠 Dock
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn}
                onClick={() => onCallService("vacuum", "locate", entity.entity_id)}
              >
                🔔 Locate
              </button>
            </div>
          </div>
        )}

        {/* FAN CONTROLS */}
        {entity.domain === "fan" && (
          <div className={styles.modalBody}>
            <div className={styles.modalBtnRow}>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn + (!isOn ? " " + styles.modalPrimaryBtn : "")}
                onClick={() => onCallService("fan", "turn_off", entity.entity_id)}
              >
                Off
              </button>
              {fanSteps.map((pct) => (
                <button
                  key={pct}
                  type="button"
                  disabled={busy}
                  className={styles.modalActionBtn + (isOn && entity.percentage === pct ? " " + styles.modalPrimaryBtn : "")}
                  onClick={() => onCallService("fan", "set_percentage", entity.entity_id, { percentage: pct })}
                >
                  {pct}%
                </button>
              ))}
            </div>
          </div>
        )}

        {/* LIGHT CONTROLS */}
        {entity.domain === "light" && (
          <div className={styles.modalBody}>
            <div className={styles.modalBtnRow}>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn + (isOn ? " " + styles.modalPrimaryBtn : "")}
                onClick={() => onCallService("light", "turn_on", entity.entity_id)}
              >
                💡 Turn On
              </button>
              <button
                type="button"
                disabled={busy}
                className={styles.modalActionBtn + (!isOn ? " " + styles.modalPrimaryBtn : "")}
                onClick={() => onCallService("light", "turn_off", entity.entity_id)}
              >
                Turn Off
              </button>
            </div>

            {entity.supports_brightness && (
              <div className={styles.modalControlGroup}>
                <div className={styles.modalLabelRow}>
                  <span>Brightness</span>
                  <span>{localBrightness}%</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={100}
                  value={localBrightness}
                  className={styles.rangeSlider}
                  onChange={(e) => setLocalBrightness(Number(e.target.value))}
                  onMouseUp={(e) =>
                    onCallService("light", "turn_on", entity.entity_id, {
                      brightness_pct: Number((e.target as HTMLInputElement).value)
                    })
                  }
                  onTouchEnd={(e) =>
                    onCallService("light", "turn_on", entity.entity_id, {
                      brightness_pct: Number((e.target as HTMLInputElement).value)
                    })
                  }
                />
              </div>
            )}

            {entity.supports_color_temp && (
              <div className={styles.modalControlGroup}>
                <div className={styles.modalLabelRow}>
                  <span>Color Temp</span>
                  <span>{localKelvin}K</span>
                </div>
                <input
                  type="range"
                  min={entity.min_kelvin || 2000}
                  max={entity.max_kelvin || 6500}
                  step={100}
                  value={localKelvin}
                  className={styles.rangeSlider}
                  onChange={(e) => setLocalKelvin(Number(e.target.value))}
                  onMouseUp={(e) =>
                    onCallService("light", "turn_on", entity.entity_id, {
                      color_temp_kelvin: Number((e.target as HTMLInputElement).value)
                    })
                  }
                  onTouchEnd={(e) =>
                    onCallService("light", "turn_on", entity.entity_id, {
                      color_temp_kelvin: Number((e.target as HTMLInputElement).value)
                    })
                  }
                />
              </div>
            )}

            {entity.supports_color && (
              <div className={styles.modalControlGroup}>
                <div className={styles.modalLabelRow}>
                  <span>Color</span>
                </div>
                <div className={styles.colorSwatches}>
                  {COLOR_PRESETS.map((c) => (
                    <button
                      key={c.label}
                      type="button"
                      disabled={busy}
                      title={c.label}
                      className={styles.colorSwatch}
                      style={{ background: c.hex }}
                      onClick={() => onCallService("light", "turn_on", entity.entity_id, { rgb_color: c.rgb })}
                    />
                  ))}
                </div>
              </div>
            )}

            {childSegments.length > 0 && (
              <div className={styles.modalControlGroup}>
                <div className={styles.modalLabelRow}>
                  <span>LED Segments ({childSegments.length})</span>
                </div>
                <div className={styles.segmentsGrid}>
                  {childSegments.map((seg, idx) => {
                    const segOn = seg.state === "on";
                    return (
                      <button
                        key={seg.entity_id}
                        type="button"
                        disabled={busy}
                        className={styles.segPill + (segOn ? " " + styles.segPillOn : "")}
                        onClick={() => onCallService("light", segOn ? "turn_off" : "turn_on", seg.entity_id)}
                      >
                        S{idx + 1}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
