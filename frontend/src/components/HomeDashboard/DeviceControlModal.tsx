import React, { useState, useEffect } from "react";
import styles from "./HomeDashboard.module.css";

export interface TelemetryAlert {
  label: string;
  severity: "warn" | "error";
}

export interface DeviceTelemetry {
  cycle_status?: string;
  remaining_at?: string;
  delayed_start_at?: string;
  progress_pct?: number;
  current_room?: string;
  cleaning_time_min?: number;
  humidity_pct?: number;
  fridge_temp?: number;
  fridge_temp_entity_id?: string;
  fridge_temp_min?: number;
  fridge_temp_max?: number;
  freezer_temp?: number;
  freezer_temp_entity_id?: string;
  freezer_temp_min?: number;
  freezer_temp_max?: number;
  power_w?: number;
  energy_today_kwh?: number;
  energy_month_kwh?: number;
  current_limit_a?: number;
  current_limit_entity_id?: string;
  current_limit_min?: number;
  current_limit_max?: number;
  active_modes?: string[];
  alerts?: TelemetryAlert[];
}

export interface CompanionEntity {
  entity_id: string;
  domain: "select" | "button" | "switch";
  label: string;
  state: string;
  options?: string[];
}

export interface VehicleTire {
  psi: number | null;
  unit: string;
  warn: boolean;
}

export interface VehicleData {
  online: boolean;
  plugged_in: boolean;
  charging_state: string | null;
  range_mi: number | null;
  charger_power_kw: number | null;
  charge_rate_mph: number | null;
  inside_temp: number | null;
  outside_temp: number | null;
  odometer_mi?: number | null;
  locked: boolean | null;
  location: string | null;
  active_flags?: string[];
  tires?: { fl: VehicleTire; fr: VehicleTire; rl: VehicleTire; rr: VehicleTire } | null;
  nav?: { destination: string; soc_at_arrival: number | null; distance_mi: number | null; traffic_delay_min: number | null } | null;
  climate: { entity_id: string; state: string; target_temp: number } | null;
  cabin_overheat?: { entity_id: string; state: string; hvac_modes: string[] } | null;
  locks: Array<{ entity_id: string; label: string; state: string }>;
  covers: Array<{ entity_id: string; label: string; state: string }>;
  numbers: Array<{ entity_id: string; label: string; value: number | null; min: number; max: number; step: number; unit: string }>;
  switches: CompanionEntity[];
  selects: CompanionEntity[];
  buttons: CompanionEntity[];
}

export interface ModalHomeEntity {
  entity_id: string;
  domain: string;
  area?: string | null;
  name: string;
  state: string;
  platform?: string | null;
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
  fan_speed?: string | null;
  fan_speed_list?: string[] | null;
  battery_pct: number | null;
  remote_entity_id?: string | null;
  companions?: CompanionEntity[] | null;
  telemetry?: DeviceTelemetry | null;
  vehicle?: VehicleData | null;
}

function formatOptionLabel(raw: string): string {
  return raw
    .replace(/_plus\b/gi, "+")
    .replace(/\bvac_and_mop\b/gi, "Vac & Mop")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const TV_QUICK_APPS: Array<{ label: string; activity: string }> = [
  { label: "YouTube", activity: "https://www.youtube.com" },
  { label: "Netflix", activity: "https://www.netflix.com/title" },
  { label: "Crunchyroll", activity: "crunchyroll://" },
  { label: "Plex", activity: "plex://" },
  { label: "Twitch", activity: "twitch://home" },
  { label: "Prime Video", activity: "https://app.primevideo.com" },
  { label: "Disney+", activity: "https://www.disneyplus.com" },
  { label: "Spotify", activity: "spotify://" }
];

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
  const [localAmps, setLocalAmps] = useState<number>(entity.telemetry?.current_limit_a ?? 32);
  const [localFridgeTemp, setLocalFridgeTemp] = useState<number | undefined>(entity.telemetry?.fridge_temp);
  const [localFreezerTemp, setLocalFreezerTemp] = useState<number | undefined>(entity.telemetry?.freezer_temp);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [awaitingTarget, setAwaitingTarget] = useState<{
    key: string;
    field: "amps" | "fridge_temp" | "freezer_temp" | "state";
    value: number | string;
  } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const isFridge = entity.domain === "switch" && /refrigerator|fridge/i.test(entity.entity_id);
  const isEvCharger =
    entity.domain === "switch" &&
    (/emporia|ev_charger|evse/i.test(entity.entity_id) || Boolean(entity.telemetry?.current_limit_entity_id));
  const titleText = isFridge ? "Refrigerator" : isEvCharger ? `${entity.name} EV Charger` : entity.name;
  const activePendingKey = awaitingTarget?.key || pendingKey;
  const isModalBusy = busy || activePendingKey !== null;

  const runAction = async (
    key: string,
    domain: string,
    service: string,
    entityId: string,
    serviceData?: Record<string, unknown>,
    waitFor?: { field: "amps" | "fridge_temp" | "freezer_temp" | "state"; value: number | string }
  ) => {
    setPendingKey(key);
    if (waitFor) {
      setAwaitingTarget({ key, field: waitFor.field, value: waitFor.value });
    }
    try {
      await onCallService(domain, service, entityId, serviceData);
    } finally {
      setPendingKey((prev) => (prev === key ? null : prev));
    }
  };

  // Clear cloud-confirmation wait once HA reports the target value (or after 12s safety timeout)
  useEffect(() => {
    if (!awaitingTarget) return;
    const confirmed =
      (awaitingTarget.field === "amps" && entity.telemetry?.current_limit_a === awaitingTarget.value) ||
      (awaitingTarget.field === "fridge_temp" && entity.telemetry?.fridge_temp === awaitingTarget.value) ||
      (awaitingTarget.field === "freezer_temp" && entity.telemetry?.freezer_temp === awaitingTarget.value) ||
      (awaitingTarget.field === "state" && entity.state === awaitingTarget.value);
    if (confirmed) {
      setAwaitingTarget(null);
      return;
    }
    const timer = window.setTimeout(() => setAwaitingTarget(null), 12000);
    return () => window.clearTimeout(timer);
  }, [
    awaitingTarget,
    entity.state,
    entity.telemetry?.current_limit_a,
    entity.telemetry?.fridge_temp,
    entity.telemetry?.freezer_temp
  ]);

  useEffect(() => {
    if (awaitingTarget?.field === "amps") return;
    if (entity.telemetry?.current_limit_a !== undefined) setLocalAmps(entity.telemetry.current_limit_a);
  }, [entity.telemetry?.current_limit_a, awaitingTarget]);

  useEffect(() => {
    if (awaitingTarget?.field === "fridge_temp") return;
    if (entity.telemetry?.fridge_temp !== undefined) setLocalFridgeTemp(entity.telemetry.fridge_temp);
  }, [entity.telemetry?.fridge_temp, awaitingTarget]);

  useEffect(() => {
    if (awaitingTarget?.field === "freezer_temp") return;
    if (entity.telemetry?.freezer_temp !== undefined) setLocalFreezerTemp(entity.telemetry.freezer_temp);
  }, [entity.telemetry?.freezer_temp, awaitingTarget]);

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
      if (e.key === "Escape") {
        onClose();
        return;
      }
      if (!entity.remote_entity_id) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) return;
      const keyMap: Record<string, string> = {
        ArrowUp: "DPAD_UP",
        ArrowDown: "DPAD_DOWN",
        ArrowLeft: "DPAD_LEFT",
        ArrowRight: "DPAD_RIGHT",
        Enter: "DPAD_CENTER",
        Backspace: "BACK"
      };
      const cmd = keyMap[e.key];
      if (cmd) {
        e.preventDefault();
        onCallService("remote", "send_command", entity.remote_entity_id, { command: cmd });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, entity.remote_entity_id, onCallService]);

  const fanSteps =
    entity.percentage_step && entity.percentage_step >= 20 && entity.percentage_step <= 50
      ? Array.from({ length: Math.round(100 / entity.percentage_step) }, (_, idx) =>
          Math.min(100, (idx + 1) * entity.percentage_step!)
        )
      : [25, 50, 75, 100];

  const isOn = entity.state === "on" || entity.state === "playing" || entity.state === "cleaning";

  return (
    <div className={styles.modalBackdrop} onClick={onClose} role="dialog" aria-modal="true" aria-label={titleText}>
      <div className={styles.modalCard} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <div>
            <h2 className={styles.modalTitle}>{titleText}</h2>
            <p className={styles.modalSubtitle}>
              {isModalBusy ? (
                <>
                  {entity.area ? `${entity.area} · ` : ""}
                  <span className={styles.btnSpinner} aria-hidden="true" /> Updating…
                </>
              ) : (
                [
                  entity.area,
                  isFridge
                    ? (entity.state === "on" ? "Express Mode On" : "Normal")
                    : isEvCharger
                      ? (entity.telemetry?.cycle_status || (entity.state === "on" ? "Ready" : "Paused"))
                      : entity.state
                ]
                  .filter(Boolean)
                  .join(" · ")
              )}
            </p>
          </div>
          <button type="button" className={styles.modalCloseBtn} onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        {/* VEHICLE CONTROLS (unified card for Tesla / EV integrations) */}
        {entity.domain === "vehicle" && entity.vehicle && (() => {
          const v = entity.vehicle;
          const primarySwitches = v.switches.filter((s) => /charge$|defrost$/i.test(s.entity_id));
          const settingSwitches = v.switches.filter((s) => !/charge$|defrost$/i.test(s.entity_id));
          const climateOn = v.climate && v.climate.state !== "off";

          return (
            <div className={styles.modalBody}>
              {/* Live Telemetry Grid */}
              <div className={styles.vehicleTelemetryGrid}>
                <div className={styles.vehicleStatBox}>
                  <span className={styles.vehicleStatLabel}>Battery</span>
                  <span className={styles.vehicleStatVal}>
                    {entity.battery_pct !== null ? `${Math.round(entity.battery_pct)}%` : "—"}
                    {v.range_mi !== null ? ` · ${v.range_mi} mi` : ""}
                  </span>
                </div>
                <div className={styles.vehicleStatBox}>
                  <span className={styles.vehicleStatLabel}>Charging</span>
                  <span className={styles.vehicleStatVal}>
                    {v.charging_state === "charging"
                      ? `⚡ ${v.charger_power_kw ?? 0} kW${v.charge_rate_mph ? ` (${Math.round(v.charge_rate_mph)} mph)` : ""}`
                      : v.plugged_in
                        ? "Plugged in"
                        : "Unplugged"}
                  </span>
                </div>
                <div className={styles.vehicleStatBox}>
                  <span className={styles.vehicleStatLabel}>Cabin / Outside</span>
                  <span className={styles.vehicleStatVal}>
                    {v.inside_temp !== null ? `${v.inside_temp}°` : "—"} / {v.outside_temp !== null ? `${v.outside_temp}°` : "—"}
                  </span>
                </div>
                <div className={styles.vehicleStatBox}>
                  <span className={styles.vehicleStatLabel}>Status</span>
                  <span className={styles.vehicleStatVal}>
                    {v.locked === null ? "" : v.locked ? "🔒 Locked · " : "🔓 Unlocked · "}
                    {v.online ? "Online" : "Asleep"}
                  </span>
                </div>
                {v.odometer_mi !== null && v.odometer_mi !== undefined && (
                  <div className={styles.vehicleStatBox}>
                    <span className={styles.vehicleStatLabel}>Odometer</span>
                    <span className={styles.vehicleStatVal}>{v.odometer_mi.toLocaleString()} mi</span>
                  </div>
                )}
              </div>

              {v.active_flags && v.active_flags.length > 0 && (
                <div className={styles.modalPillWrap}>
                  {v.active_flags.map((flag) => (
                    <span key={flag} className={styles.vehicleFlagPill}>
                      ● {flag}
                    </span>
                  ))}
                </div>
              )}

              {v.nav && (
                <div className={styles.nowPlayingBox}>
                  <div className={styles.nowPlayingTitle}>🧭 {v.nav.destination}</div>
                  <div className={styles.nowPlayingSub}>
                    {[
                      v.nav.distance_mi !== null ? `${Math.round(v.nav.distance_mi)} mi` : null,
                      v.nav.soc_at_arrival !== null ? `Arrive ${Math.round(v.nav.soc_at_arrival)}%` : null,
                      v.nav.traffic_delay_min ? `+${Math.round(v.nav.traffic_delay_min)}m traffic` : null
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
              )}

              {/* 4-Corner Tire Pressure Grid */}
              {v.tires && (
                <div className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>Tire Pressure</span>
                  </div>
                  <div className={styles.tireGrid}>
                    {(
                      [
                        ["FL", v.tires.fl],
                        ["FR", v.tires.fr],
                        ["RL", v.tires.rl],
                        ["RR", v.tires.rr]
                      ] as const
                    ).map(([corner, t]) => (
                      <div
                        key={corner}
                        className={styles.tireCell + (t.warn ? " " + styles.tireCellWarn : "")}
                      >
                        <span className={styles.tireCorner}>{corner}</span>
                        <span className={styles.tirePsi}>
                          {t.psi !== null ? `${t.psi} ${t.unit}` : "—"}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Climate & Comfort */}
              {v.climate && (
                <div className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>Cabin Climate</span>
                    <span>{climateOn ? `On · ${Math.round(v.climate.target_temp)}°` : "Off"}</span>
                  </div>
                  <div className={styles.modalBtnRow}>
                    <button
                      type="button"
                      className={styles.modalActionBtn + (climateOn ? " " + styles.modalPrimaryBtn : "")}
                      onClick={() =>
                        onCallService("climate", climateOn ? "turn_off" : "turn_on", v.climate!.entity_id)
                      }
                    >
                      {climateOn ? "❄️ Climate On" : "❄️ Turn On Climate"}
                    </button>
                    <button
                      type="button"
                      className={styles.modalActionBtn}
                      onClick={() =>
                        onCallService("climate", "set_temperature", v.climate!.entity_id, {
                          temperature: Math.round(v.climate!.target_temp) - 1
                        })
                      }
                    >
                      −1°
                    </button>
                    <button
                      type="button"
                      className={styles.modalActionBtn}
                      onClick={() =>
                        onCallService("climate", "set_temperature", v.climate!.entity_id, {
                          temperature: Math.round(v.climate!.target_temp) + 1
                        })
                      }
                    >
                      +1°
                    </button>
                  </div>
                </div>
              )}

              {/* Cabin Overheat Protection */}
              {v.cabin_overheat && (
                <div className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>Cabin Overheat Protection</span>
                    <span>{formatOptionLabel(v.cabin_overheat.state)}</span>
                  </div>
                  <div className={styles.modalPillWrap}>
                    {v.cabin_overheat.hvac_modes.map((m) => (
                      <button
                        key={m}
                        type="button"
                        className={
                          styles.stepPill + (v.cabin_overheat!.state === m ? " " + styles.stepPillActive : "")
                        }
                        onClick={() =>
                          onCallService("climate", "set_hvac_mode", v.cabin_overheat!.entity_id, { hvac_mode: m })
                        }
                      >
                        {formatOptionLabel(m)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Primary Switches (Charge, Defrost) */}
              {primarySwitches.length > 0 && (
                <div className={styles.modalBtnRow}>
                  {primarySwitches.map((sw) => {
                    const swOn = sw.state === "on";
                    return (
                      <button
                        key={sw.entity_id}
                        type="button"
                        className={styles.modalActionBtn + (swOn ? " " + styles.modalPrimaryBtn : "")}
                        onClick={() => onCallService("switch", swOn ? "turn_off" : "turn_on", sw.entity_id)}
                      >
                        {sw.label}: {swOn ? "On" : "Off"}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Locks & Covers */}
              {(v.locks.length > 0 || v.covers.length > 0) && (
                <div className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>Access &amp; Covers</span>
                  </div>
                  <div className={styles.modalBtnRow}>
                    {v.locks.map((lk) => {
                      const isLocked = lk.state === "locked";
                      return (
                        <button
                          key={lk.entity_id}
                          type="button"
                          className={styles.modalActionBtn + (isLocked ? " " + styles.modalPrimaryBtn : "")}
                          onClick={() => onCallService("lock", isLocked ? "unlock" : "lock", lk.entity_id)}
                        >
                          {isLocked ? "🔒" : "🔓"} {lk.label}
                        </button>
                      );
                    })}
                    {v.covers.map((cv) => {
                      const isOpen = cv.state === "open";
                      return (
                        <button
                          key={cv.entity_id}
                          type="button"
                          className={styles.modalActionBtn + (isOpen ? " " + styles.modalPrimaryBtn : "")}
                          onClick={() => onCallService("cover", isOpen ? "close_cover" : "open_cover", cv.entity_id)}
                        >
                          {cv.label}: {cv.state}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Charging Sliders (Charge Limit %, Charge Current A) */}
              {v.numbers.map((num) => (
                <div key={num.entity_id} className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>{num.label}</span>
                    <span>{num.value !== null ? `${num.value}${num.unit}` : "—"}</span>
                  </div>
                  <input
                    type="range"
                    min={num.min}
                    max={num.max}
                    step={num.step || 1}
                    defaultValue={num.value ?? num.min}
                    className={styles.rangeSlider}
                    onMouseUp={(e) =>
                      onCallService("number", "set_value", num.entity_id, {
                        value: Number((e.target as HTMLInputElement).value)
                      })
                    }
                    onTouchEnd={(e) =>
                      onCallService("number", "set_value", num.entity_id, {
                        value: Number((e.target as HTMLInputElement).value)
                      })
                    }
                  />
                </div>
              ))}

              {/* Seat Heaters & Steering Wheel Heater */}
              {v.selects.map((sel) => (
                <div key={sel.entity_id} className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>{sel.label}</span>
                    <span>{sel.state && sel.state !== "unknown" ? formatOptionLabel(sel.state) : "—"}</span>
                  </div>
                  <div className={styles.modalPillWrap}>
                    {sel.options!.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        className={styles.stepPill + (sel.state === opt ? " " + styles.stepPillActive : "")}
                        onClick={() => onCallService("select", "select_option", sel.entity_id, { option: opt })}
                      >
                        {formatOptionLabel(opt)}
                      </button>
                    ))}
                  </div>
                </div>
              ))}

              {/* Quick Actions (Wake, Flash, Honk, Homelink, Fart, etc.) */}
              {v.buttons.length > 0 && (
                <div className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>Actions</span>
                  </div>
                  <div className={styles.modalBtnRow}>
                    {v.buttons.map((btn) => (
                      <button
                        key={btn.entity_id}
                        type="button"
                        className={styles.modalActionBtn}
                        onClick={() => onCallService("button", "press", btn.entity_id)}
                      >
                        ⚡ {btn.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Collapsible Vehicle Settings (Sentry Mode, Auto Seat Climate, etc.) */}
              {settingSwitches.length > 0 && (
                <div className={styles.modalControlGroup}>
                  <button
                    type="button"
                    className={styles.companionToggleHeader}
                    onClick={() => setSettingsOpen((prev) => !prev)}
                    aria-expanded={settingsOpen}
                  >
                    <span>⚙️ Vehicle Settings ({settingSwitches.length})</span>
                    <span>{settingsOpen ? "▾" : "▸"}</span>
                  </button>
                  {settingsOpen && (
                    <div className={styles.modalPillWrap}>
                      {settingSwitches.map((sw) => {
                        const swOn = sw.state === "on";
                        return (
                          <button
                            key={sw.entity_id}
                            type="button"
                            className={styles.stepPill + (swOn ? " " + styles.stepPillActive : "")}
                            onClick={() => onCallService("switch", swOn ? "turn_off" : "turn_on", sw.entity_id)}
                          >
                            {sw.label}: {swOn ? "On" : "Off"}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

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
                step={1}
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
              <div className={styles.modalBtnRow}>
                {([-5, -1, 1, 5] as const).map((delta) => (
                  <button
                    key={delta}
                    type="button"
                    disabled={busy || (delta < 0 && localVolume <= 0) || (delta > 0 && localVolume >= 100)}
                    className={styles.modalActionBtn}
                    onClick={() => {
                      const next = Math.max(0, Math.min(100, localVolume + delta));
                      setLocalVolume(next);
                      onCallService("media_player", "volume_set", entity.entity_id, {
                        volume_level: Number((next / 100).toFixed(2))
                      });
                    }}
                  >
                    {delta > 0 ? `+${delta}%` : `${delta}%`}
                  </button>
                ))}
              </div>
            </div>

            {entity.remote_entity_id && (
              <div className={styles.remoteSection}>
                <div className={styles.modalLabelRow}>
                  <span>TV Remote</span>
                  <span className={styles.remoteHint}>Arrow keys supported</span>
                </div>

                <div className={styles.dpadGrid} role="group" aria-label="TV directional pad">
                  <div />
                  <button
                    type="button"
                    className={styles.dpadBtn}
                    aria-label="Up"
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "DPAD_UP" })}
                  >
                    ▲
                  </button>
                  <div />
                  <button
                    type="button"
                    className={styles.dpadBtn}
                    aria-label="Left"
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "DPAD_LEFT" })}
                  >
                    ◀
                  </button>
                  <button
                    type="button"
                    className={styles.dpadBtn + " " + styles.dpadOk}
                    aria-label="OK"
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "DPAD_CENTER" })}
                  >
                    OK
                  </button>
                  <button
                    type="button"
                    className={styles.dpadBtn}
                    aria-label="Right"
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "DPAD_RIGHT" })}
                  >
                    ▶
                  </button>
                  <div />
                  <button
                    type="button"
                    className={styles.dpadBtn}
                    aria-label="Down"
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "DPAD_DOWN" })}
                  >
                    ▼
                  </button>
                  <div />
                </div>

                <div className={styles.modalBtnRow}>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "BACK" })}
                  >
                    ← Back
                  </button>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "HOME" })}
                  >
                    ⌂ Home
                  </button>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "POWER" })}
                  >
                    ⏻ Power
                  </button>
                </div>

                <div className={styles.modalBtnRow}>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "MEDIA_REWIND" })}
                    title="Rewind"
                  >
                    ⏪
                  </button>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "MEDIA_PLAY_PAUSE" })}
                    title="Play / Pause"
                  >
                    ⏯
                  </button>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "MEDIA_FAST_FORWARD" })}
                    title="Fast Forward"
                  >
                    ⏩
                  </button>
                </div>

                <div className={styles.modalBtnRow}>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "VOLUME_DOWN" })}
                    title="Volume Down"
                  >
                    🔉 Vol −
                  </button>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "MUTE" })}
                    title="Mute"
                  >
                    🔇 Mute
                  </button>
                  <button
                    type="button"
                    className={styles.modalActionBtn}
                    onClick={() => onCallService("remote", "send_command", entity.remote_entity_id!, { command: "VOLUME_UP" })}
                    title="Volume Up"
                  >
                    🔊 Vol +
                  </button>
                </div>

                <div className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>Quick Launch</span>
                  </div>
                  <div className={styles.quickAppGrid}>
                    {TV_QUICK_APPS.map((app) => {
                      const appKey = `app-${app.label}`;
                      const isAppPending = pendingKey === appKey;
                      return (
                        <button
                          key={app.activity}
                          type="button"
                          disabled={isModalBusy}
                          className={styles.quickAppBtn + (isAppPending ? " " + styles.btnPending : "")}
                          onClick={() =>
                            runAction(appKey, "remote", "turn_on", entity.remote_entity_id!, { activity: app.activity })
                          }
                        >
                          {isAppPending && <span className={styles.btnSpinner} aria-hidden="true" />}
                          {app.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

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
            {entity.fan_speed_list && entity.fan_speed_list.length > 0 && (
              <div className={styles.modalControlGroup}>
                <div className={styles.modalLabelRow}>
                  <span>Suction Power</span>
                  <span>{entity.fan_speed ? formatOptionLabel(entity.fan_speed) : "—"}</span>
                </div>
                <div className={styles.modalPillWrap}>
                  {entity.fan_speed_list.map((spd) => (
                    <button
                      key={spd}
                      type="button"
                      disabled={busy}
                      className={styles.stepPill + (entity.fan_speed === spd ? " " + styles.stepPillActive : "")}
                      onClick={() => onCallService("vacuum", "set_fan_speed", entity.entity_id, { fan_speed: spd })}
                    >
                      {formatOptionLabel(spd)}
                    </button>
                  ))}
                </div>
              </div>
            )}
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

        {/* REFRIGERATOR DETAILS & EXPRESS MODE */}
        {isFridge && (
          <div className={styles.modalBody}>
            <div className={styles.modalControlGroup}>
              <div className={styles.modalLabelRow}>
                <span>Fridge Temperature</span>
                <div className={styles.climateControls}>
                  <button
                    type="button"
                    className={styles.tempBtn}
                    disabled={
                      isModalBusy ||
                      !entity.telemetry?.fridge_temp_entity_id ||
                      localFridgeTemp === undefined ||
                      localFridgeTemp <= (entity.telemetry.fridge_temp_min ?? 33)
                    }
                    aria-label="Decrease fridge temperature"
                    onClick={() => {
                      const next = localFridgeTemp! - 1;
                      setLocalFridgeTemp(next);
                      runAction(
                        "fridge-temp",
                        "number",
                        "set_value",
                        entity.telemetry!.fridge_temp_entity_id!,
                        { value: next },
                        { field: "fridge_temp", value: next }
                      );
                    }}
                  >
                    −
                  </button>
                  <span style={{ minWidth: "3.4rem", textAlign: "center", fontWeight: 600 }}>
                    {activePendingKey === "fridge-temp" && <span className={styles.btnSpinner} aria-hidden="true" />}{" "}
                    {localFridgeTemp !== undefined ? `${localFridgeTemp}°F` : "—"}
                  </span>
                  <button
                    type="button"
                    className={styles.tempBtn}
                    disabled={
                      isModalBusy ||
                      !entity.telemetry?.fridge_temp_entity_id ||
                      localFridgeTemp === undefined ||
                      localFridgeTemp >= (entity.telemetry.fridge_temp_max ?? 43)
                    }
                    aria-label="Increase fridge temperature"
                    onClick={() => {
                      const next = localFridgeTemp! + 1;
                      setLocalFridgeTemp(next);
                      runAction(
                        "fridge-temp",
                        "number",
                        "set_value",
                        entity.telemetry!.fridge_temp_entity_id!,
                        { value: next },
                        { field: "fridge_temp", value: next }
                      );
                    }}
                  >
                    +
                  </button>
                </div>
              </div>
              <div className={styles.modalLabelRow} style={{ marginTop: "0.5rem" }}>
                <span>Freezer Temperature</span>
                <div className={styles.climateControls}>
                  <button
                    type="button"
                    className={styles.tempBtn}
                    disabled={
                      isModalBusy ||
                      !entity.telemetry?.freezer_temp_entity_id ||
                      localFreezerTemp === undefined ||
                      localFreezerTemp <= (entity.telemetry.freezer_temp_min ?? -7)
                    }
                    aria-label="Decrease freezer temperature"
                    onClick={() => {
                      const next = localFreezerTemp! - 1;
                      setLocalFreezerTemp(next);
                      runAction(
                        "freezer-temp",
                        "number",
                        "set_value",
                        entity.telemetry!.freezer_temp_entity_id!,
                        { value: next },
                        { field: "freezer_temp", value: next }
                      );
                    }}
                  >
                    −
                  </button>
                  <span style={{ minWidth: "3.4rem", textAlign: "center", fontWeight: 600 }}>
                    {activePendingKey === "freezer-temp" && <span className={styles.btnSpinner} aria-hidden="true" />}{" "}
                    {localFreezerTemp !== undefined ? `${localFreezerTemp}°F` : "—"}
                  </span>
                  <button
                    type="button"
                    className={styles.tempBtn}
                    disabled={
                      isModalBusy ||
                      !entity.telemetry?.freezer_temp_entity_id ||
                      localFreezerTemp === undefined ||
                      localFreezerTemp >= (entity.telemetry.freezer_temp_max ?? 5)
                    }
                    aria-label="Increase freezer temperature"
                    onClick={() => {
                      const next = localFreezerTemp! + 1;
                      setLocalFreezerTemp(next);
                      runAction(
                        "freezer-temp",
                        "number",
                        "set_value",
                        entity.telemetry!.freezer_temp_entity_id!,
                        { value: next },
                        { field: "freezer_temp", value: next }
                      );
                    }}
                  >
                    +
                  </button>
                </div>
              </div>
            </div>

            {entity.telemetry?.alerts && entity.telemetry.alerts.length > 0 && (
              <div className={styles.telemetryRow}>
                {entity.telemetry.alerts.map((al) => (
                  <span
                    key={al.label}
                    className={al.severity === "error" ? styles.telemetryAlertError : styles.telemetryAlertWarn}
                  >
                    {al.severity === "error" ? "🚨" : "⚠"} {al.label}
                  </span>
                ))}
              </div>
            )}

            <div className={styles.modalControlGroup}>
              <div className={styles.modalLabelRow}>
                <span>Express Freeze Mode</span>
                <span>{entity.state === "on" ? "On" : "Off"}</span>
              </div>
              <button
                type="button"
                disabled={isModalBusy}
                className={
                  styles.modalActionBtn +
                  (entity.state === "on" ? " " + styles.stepPillActive : "") +
                  (pendingKey === "fridge-express" ? " " + styles.btnPending : "")
                }
                onClick={() =>
                  runAction("fridge-express", "switch", entity.state === "on" ? "turn_off" : "turn_on", entity.entity_id)
                }
              >
                {pendingKey === "fridge-express" ? (
                  <>
                    <span className={styles.btnSpinner} aria-hidden="true" /> Updating…
                  </>
                ) : entity.state === "on" ? (
                  "❄️ Turn Off Express Mode"
                ) : (
                  "❄️ Turn On Express Mode"
                )}
              </button>
            </div>
          </div>
        )}

        {/* EV CHARGER CONTROLS (Emporia) */}
        {isEvCharger && (
          <div className={styles.modalBody}>
            <div className={styles.modalControlGroup}>
              <div className={styles.modalLabelRow}>
                <span>Status</span>
                <span>{entity.telemetry?.cycle_status || (entity.state === "on" ? "Enabled" : "Paused")}</span>
              </div>
              <div className={styles.modalLabelRow}>
                <span>Live Power</span>
                <span>
                  {entity.telemetry?.power_w !== undefined
                    ? entity.telemetry.power_w >= 1000
                      ? `${(entity.telemetry.power_w / 1000).toFixed(2)} kW`
                      : `${entity.telemetry.power_w} W`
                    : "—"}
                </span>
              </div>
              <div className={styles.modalLabelRow}>
                <span>Energy Today</span>
                <span>
                  {entity.telemetry?.energy_today_kwh !== undefined ? `${entity.telemetry.energy_today_kwh} kWh` : "—"}
                </span>
              </div>
              <div className={styles.modalLabelRow}>
                <span>Energy This Month</span>
                <span>
                  {entity.telemetry?.energy_month_kwh !== undefined ? `${entity.telemetry.energy_month_kwh} kWh` : "—"}
                </span>
              </div>
            </div>

            {entity.telemetry?.current_limit_entity_id && (
              <div className={styles.modalControlGroup}>
                <div className={styles.modalLabelRow}>
                  <span>Current Limit</span>
                  <span>
                    {activePendingKey?.startsWith("ev-amps") && <span className={styles.btnSpinner} aria-hidden="true" />}{" "}
                    {localAmps} A
                  </span>
                </div>
                <input
                  type="range"
                  min={entity.telemetry.current_limit_min ?? 6}
                  max={entity.telemetry.current_limit_max ?? 40}
                  step={1}
                  value={localAmps}
                  disabled={isModalBusy}
                  className={styles.rangeSlider}
                  onChange={(e) => setLocalAmps(Number(e.target.value))}
                  onMouseUp={(e) => {
                    const val = Number((e.target as HTMLInputElement).value);
                    runAction(
                      "ev-amps",
                      "number",
                      "set_value",
                      entity.telemetry!.current_limit_entity_id!,
                      { value: val },
                      { field: "amps", value: val }
                    );
                  }}
                  onTouchEnd={(e) => {
                    const val = Number((e.target as HTMLInputElement).value);
                    runAction(
                      "ev-amps",
                      "number",
                      "set_value",
                      entity.telemetry!.current_limit_entity_id!,
                      { value: val },
                      { field: "amps", value: val }
                    );
                  }}
                />
                <div className={styles.modalPillWrap}>
                  {[16, 24, 32, 40]
                    .filter(
                      (a) =>
                        a >= (entity.telemetry?.current_limit_min ?? 6) &&
                        a <= (entity.telemetry?.current_limit_max ?? 40)
                    )
                    .map((amps) => (
                      <button
                        key={amps}
                        type="button"
                        disabled={isModalBusy}
                        className={
                          styles.stepPill +
                          (localAmps === amps ? " " + styles.stepPillActive : "") +
                          (activePendingKey === `ev-amps-${amps}` ? " " + styles.btnPending : "")
                        }
                        onClick={() => {
                          setLocalAmps(amps);
                          runAction(
                            `ev-amps-${amps}`,
                            "number",
                            "set_value",
                            entity.telemetry!.current_limit_entity_id!,
                            { value: amps },
                            { field: "amps", value: amps }
                          );
                        }}
                      >
                        {activePendingKey === `ev-amps-${amps}` && <span className={styles.btnSpinner} aria-hidden="true" />}
                        {amps}A
                      </button>
                    ))}
                </div>
              </div>
            )}

            <div className={styles.modalControlGroup}>
              <button
                type="button"
                disabled={isModalBusy}
                className={
                  styles.modalActionBtn +
                  (entity.state === "on" ? " " + styles.stepPillActive : "") +
                  (activePendingKey === "ev-toggle" ? " " + styles.btnPending : "")
                }
                onClick={() => {
                  const nextState = entity.state === "on" ? "off" : "on";
                  runAction(
                    "ev-toggle",
                    "switch",
                    entity.state === "on" ? "turn_off" : "turn_on",
                    entity.entity_id,
                    undefined,
                    { field: "state", value: nextState }
                  );
                }}
              >
                {activePendingKey === "ev-toggle" ? (
                  <>
                    <span className={styles.btnSpinner} aria-hidden="true" /> Updating…
                  </>
                ) : entity.state === "on" ? (
                  "⏸ Pause Charging"
                ) : (
                  "⚡ Enable Charging"
                )}
              </button>
            </div>
          </div>
        )}

        {/* DYNAMIC DEVICE-REGISTRY COMPANION CONTROLS (buttons, selects, switches) */}
        {(() => {
          const comps = entity.companions || [];
          if (comps.length === 0) return null;
          const compButtons = comps.filter((c) => c.domain === "button");
          const compSelects = comps.filter((c) => c.domain === "select" && c.options && c.options.length > 0);
          const compSwitches = comps.filter((c) => c.domain === "switch");
          if (compButtons.length === 0 && compSelects.length === 0 && compSwitches.length === 0) return null;

          return (
            <div className={styles.companionSection}>
              {compButtons.length > 0 && (
                <div className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>Actions</span>
                  </div>
                  <div className={styles.modalBtnRow}>
                    {compButtons.map((btn) => {
                      const k = `btn-${btn.entity_id}`;
                      return (
                        <button
                          key={btn.entity_id}
                          type="button"
                          disabled={isModalBusy}
                          className={styles.modalActionBtn + (pendingKey === k ? " " + styles.btnPending : "")}
                          onClick={() => runAction(k, "button", "press", btn.entity_id)}
                        >
                          {pendingKey === k ? <span className={styles.btnSpinner} aria-hidden="true" /> : "⚡ "}
                          {btn.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {compSelects.map((sel) => (
                <div key={sel.entity_id} className={styles.modalControlGroup}>
                  <div className={styles.modalLabelRow}>
                    <span>{sel.label}</span>
                    <span>{sel.state && sel.state !== "unknown" ? formatOptionLabel(sel.state) : "—"}</span>
                  </div>
                  <div className={styles.modalPillWrap}>
                    {sel.options!.map((opt) => {
                      const k = `sel-${sel.entity_id}-${opt}`;
                      return (
                        <button
                          key={opt}
                          type="button"
                          disabled={isModalBusy}
                          className={
                            styles.stepPill +
                            (sel.state === opt ? " " + styles.stepPillActive : "") +
                            (pendingKey === k ? " " + styles.btnPending : "")
                          }
                          onClick={() => runAction(k, "select", "select_option", sel.entity_id, { option: opt })}
                        >
                          {pendingKey === k && <span className={styles.btnSpinner} aria-hidden="true" />}
                          {formatOptionLabel(opt)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}

              {compSwitches.length > 0 && (
                <div className={styles.modalControlGroup}>
                  <button
                    type="button"
                    className={styles.companionToggleHeader}
                    onClick={() => setSettingsOpen((v) => !v)}
                    aria-expanded={settingsOpen}
                  >
                    <span>⚙️ Device Settings ({compSwitches.length})</span>
                    <span>{settingsOpen ? "▾" : "▸"}</span>
                  </button>
                  {settingsOpen && (
                    <div className={styles.modalPillWrap}>
                      {compSwitches.map((sw) => {
                        const swOn = sw.state === "on";
                        const k = `sw-${sw.entity_id}`;
                        return (
                          <button
                            key={sw.entity_id}
                            type="button"
                            disabled={isModalBusy}
                            className={
                              styles.stepPill +
                              (swOn ? " " + styles.stepPillActive : "") +
                              (pendingKey === k ? " " + styles.btnPending : "")
                            }
                            onClick={() => runAction(k, "switch", swOn ? "turn_off" : "turn_on", sw.entity_id)}
                          >
                            {pendingKey === k && <span className={styles.btnSpinner} aria-hidden="true" />}
                            {sw.label}: {swOn ? "On" : "Off"}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
};
