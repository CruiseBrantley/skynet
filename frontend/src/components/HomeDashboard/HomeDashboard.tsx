import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import styles from "./HomeDashboard.module.css";
import { CameraCard } from "./CameraCard";
import { DeviceControlModal, type ModalHomeEntity } from "./DeviceControlModal";

interface HomeEntity extends ModalHomeEntity {
  current_temp: number | null;
  target_temp: number | null;
  hvac_action: string | null;
  hvac_modes: string[] | null;
  last_motion?: string | null;
}

type FilterKey = "all" | "on" | "camera" | "light" | "switch" | "scene" | "media_player" | "other" | "settings";
type GroupMode = "room" | "type";

const VALID_FILTERS = new Set<FilterKey>(["all", "on", "camera", "light", "switch", "scene", "media_player", "other", "settings"]);

function getInitialFilter(): FilterKey {
  try {
    const raw = new URLSearchParams(window.location.search).get("tab")?.toLowerCase() as FilterKey | undefined;
    if (raw && VALID_FILTERS.has(raw)) return raw;
  } catch {
    // ignore URL parse errors
  }
  return "all";
}

function getInitialGroupMode(): GroupMode {
  try {
    const raw = new URLSearchParams(window.location.search).get("group")?.toLowerCase();
    if (raw === "type") return "type";
  } catch {
    // ignore URL parse errors
  }
  return "room";
}

const SETTINGS_SWITCH_RE = /(?:_led|_motion_sensor|_auto_off_enabled|_auto_update_enabled|_fan_sleep_mode|_power_switch|_gradient_toggle|_dream_view_toggle|_do_not_disturb|_child_lock|_status_indicator_light|_dust_emptying|_mop_washing|_crossfade|_loudness|_night_sound|_speech_enhancement|_subwoofer_enabled|_surround_enabled|_surround_music_full_volume|_tv_autoplay|_ungroup_on_autoplay|_express_mode)$|^switch\.hue_bridge_automation_|^switch\..*adguard_home_/i;

function isSettingEntity(e: HomeEntity): boolean {
  return e.domain === "switch" && SETTINGS_SWITCH_RE.test(e.entity_id);
}

const DOMAIN_ORDER: Record<string, number> = {
  light: 1,
  fan: 2,
  switch: 3,
  media_player: 4,
  vacuum: 5,
  cover: 6,
  lock: 7,
  scene: 8
};

const DOMAIN_LABELS: Record<string, string> = {
  light: "Lights",
  fan: "Fans",
  switch: "Switches",
  media_player: "Media Players",
  vacuum: "Vacuum",
  cover: "Covers",
  lock: "Locks",
  scene: "Scenes"
};

function isEntityActive(e: HomeEntity): boolean {
  return e.state === "on" || e.state === "playing" || e.state === "cleaning" || e.state === "open";
}

function sortEntities(list: HomeEntity[]): HomeEntity[] {
  return [...list].sort((a, b) => {
    const aUnavail = a.state === "unavailable" ? 1 : 0;
    const bUnavail = b.state === "unavailable" ? 1 : 0;
    if (aUnavail !== bUnavail) return aUnavail - bUnavail;

    const aDom = DOMAIN_ORDER[a.domain] ?? 99;
    const bDom = DOMAIN_ORDER[b.domain] ?? 99;
    if (aDom !== bDom) return aDom - bDom;

    return a.name.localeCompare(b.name);
  });
}

export const HomeDashboard: React.FC = () => {
  const [entities, setEntities] = useState<HomeEntity[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>(getInitialFilter);
  const [groupMode, setGroupMode] = useState<GroupMode>(getInitialGroupMode);
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedSegments, setExpandedSegments] = useState<Record<string, boolean>>({});
  const [streamAllCams, setStreamAllCams] = useState(false);
  const [modalEntityId, setModalEntityId] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [flashId, setFlashId] = useState<string | null>(null);
  const pendingTimers = useRef<number[]>([]);

  // Sync active Home sub-tab & group mode into URL query params so refreshes restore position
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (filter === "all") params.delete("tab");
      else params.set("tab", filter);
      if (groupMode === "room") params.delete("group");
      else params.set("group", groupMode);
      const qs = params.toString();
      const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}`;
      if (`${window.location.pathname}${window.location.search}` !== nextUrl) {
        window.history.replaceState(null, "", nextUrl);
      }
    } catch {
      // ignore history errors
    }
  }, [filter, groupMode]);

  const fetchStates = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/chat/home/states", {
        credentials: "include",
        cache: "no-store"
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setError(data.error || "Unable to load Home Assistant devices.");
        return;
      }
      setEntities(Array.isArray(data.entities) ? data.entities : []);
    } catch {
      setError("Could not reach Home Assistant.");
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStates();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") fetchStates(true);
    }, 5000);
    const onVisible = () => {
      if (document.visibilityState === "visible") fetchStates(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      pendingTimers.current.forEach((t) => window.clearTimeout(t));
    };
  }, [fetchStates]);

  const scheduleConfirmRefresh = useCallback((delayMs = 800) => {
    const t = window.setTimeout(() => {
      fetchStates(true);
    }, delayMs);
    pendingTimers.current.push(t);
  }, [fetchStates]);

  const callService = async (
    domain: string,
    service: string,
    entityId: string,
    serviceData: Record<string, unknown> = {}
  ) => {
    setBusyIds((prev) => ({ ...prev, [entityId]: true }));
    try {
      const res = await fetch("/api/chat/home/service", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ domain, service, entity_id: entityId, service_data: serviceData })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        if (domain === "scene") {
          setFlashId(entityId);
          window.setTimeout(() => setFlashId((prev) => (prev === entityId ? null : prev)), 1200);
        }
        if (Array.isArray(data.updated) && data.updated.length > 0) {
          const updatedMap = new Map<string, string>(
            data.updated.map((u: { entity_id: string; state: string }) => [u.entity_id, u.state])
          );
          setEntities((prev) =>
            prev.map((item) =>
              updatedMap.has(item.entity_id) ? { ...item, state: updatedMap.get(item.entity_id)! } : item
            )
          );
        }
        await fetchStates(true);
        scheduleConfirmRefresh(1500);
      }
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        delete next[entityId];
        return next;
      });
    }
  };

  const turnOffRoom = async (roomEntities: HomeEntity[]) => {
    const targets = roomEntities.filter(
      (e) =>
        !isSettingEntity(e) &&
        (e.domain === "light" || e.domain === "switch" || e.domain === "fan") &&
        e.state === "on"
    );
    if (targets.length === 0) return;

    setBusyIds((prev) => {
      const next = { ...prev };
      for (const t of targets) next[t.entity_id] = true;
      return next;
    });

    try {
      await Promise.all(
        targets.map((t) =>
          fetch("/api/chat/home/service", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "include",
            body: JSON.stringify({ domain: t.domain, service: "turn_off", entity_id: t.entity_id })
          }).catch(() => {})
        )
      );
      await fetchStates(true);
      scheduleConfirmRefresh(1500);
    } finally {
      setBusyIds((prev) => {
        const next = { ...prev };
        for (const t of targets) delete next[t.entity_id];
        return next;
      });
    }
  };

  const climates = useMemo(
    () => entities.filter((e) => e.domain === "climate"),
    [entities]
  );

  const cameras = useMemo(
    () =>
      entities
        .filter((e) => e.domain === "camera" && e.state !== "unavailable")
        .sort((a, b) => a.name.localeCompare(b.name)),
    [entities]
  );

  const segmentsByParent = useMemo(() => {
    const map = new Map<string, HomeEntity[]>();
    for (const e of entities) {
      if (/_segment_\d+$/i.test(e.entity_id)) {
        const parentId = e.entity_id.replace(/_segment_\d+$/i, "");
        if (!map.has(parentId)) map.set(parentId, []);
        map.get(parentId)!.push(e);
      }
    }
    for (const [, list] of map.entries()) {
      list.sort((a, b) => {
        const na = parseInt(a.entity_id.match(/_segment_(\d+)$/i)?.[1] || "0", 10);
        const nb = parseInt(b.entity_id.match(/_segment_(\d+)$/i)?.[1] || "0", 10);
        return na - nb;
      });
    }
    return map;
  }, [entities]);

  const onCount = useMemo(
    () =>
      entities.filter(
        (e) =>
          !/_segment_\d+$/i.test(e.entity_id) &&
          !isSettingEntity(e) &&
          e.state !== "unavailable" &&
          (e.domain === "light" || e.domain === "switch" || e.domain === "fan") &&
          e.state === "on"
      ).length,
    [entities]
  );

  const settingsCount = useMemo(
    () => entities.filter((e) => isSettingEntity(e) && e.state !== "unavailable").length,
    [entities]
  );

  const groupedSections = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = entities.filter((e) => {
      if (e.domain === "climate" || e.domain === "camera") return false;
      // Hide unavailable entities unless explicitly searching
      if (e.state === "unavailable" && !q) return false;
      // Nest segment sub-entities under their parent light card unless explicitly searching for "segment"
      if (/_segment_\d+$/i.test(e.entity_id) && !q.includes("segment")) return false;

      const isSetting = isSettingEntity(e);
      if (filter === "settings") {
        if (!isSetting) return false;
      } else {
        // Keep config/diagnostic switches out of normal room views unless searching
        if (isSetting && !q) return false;
      }

      // Keep the All view clean by tucking Scenes into the Scenes tab unless searching
      if (filter === "all" && !q && e.domain === "scene") return false;
      if (filter === "on" && !isEntityActive(e)) return false;
      if (filter === "light" && e.domain !== "light") return false;
      if (filter === "switch" && e.domain !== "switch") return false;
      if (filter === "scene" && e.domain !== "scene") return false;
      if (filter === "media_player" && e.domain !== "media_player") return false;
      if (filter === "other" && !["fan", "vacuum", "cover", "lock"].includes(e.domain)) return false;
      if (
        q &&
        !e.name.toLowerCase().includes(q) &&
        !e.entity_id.toLowerCase().includes(q) &&
        !(e.area || "").toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });

    const map = new Map<string, HomeEntity[]>();
    for (const e of filtered) {
      const key =
        groupMode === "room"
          ? (e.area || "Other")
          : (DOMAIN_LABELS[e.domain] || e.domain);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(e);
    }

    const sections = Array.from(map.entries()).map(([label, items]) => {
      const sorted = sortEntities(items);
      const activeInGroup = sorted.filter(
        (e) => !isSettingEntity(e) && (e.domain === "light" || e.domain === "switch" || e.domain === "fan") && e.state === "on"
      ).length;
      return { label, items: sorted, activeInGroup };
    });

    sections.sort((a, b) => {
      if (a.label === "Other") return 1;
      if (b.label === "Other") return -1;
      return a.label.localeCompare(b.label);
    });

    return sections;
  }, [entities, filter, groupMode, search]);

  const handleCardAction = (e: HomeEntity) => {
    if (e.domain === "media_player" || e.domain === "vacuum" || e.domain === "fan") {
      setModalEntityId(e.entity_id);
    } else if (e.domain === "light" || e.domain === "switch") {
      callService(e.domain, e.state === "on" ? "turn_off" : "turn_on", e.entity_id);
    } else if (e.domain === "scene") {
      callService("scene", "turn_on", e.entity_id);
    } else if (e.domain === "lock") {
      callService("lock", e.state === "locked" ? "unlock" : "lock", e.entity_id);
    } else if (e.domain === "cover") {
      callService("cover", e.state === "open" ? "close_cover" : "open_cover", e.entity_id);
    }
  };

  const modalEntity = useMemo(
    () => (modalEntityId ? entities.find((e) => e.entity_id === modalEntityId) || null : null),
    [modalEntityId, entities]
  );

  return (
    <main className={styles.container}>
      <div className={styles.inner}>
        <div className={styles.topBar}>
          <div>
            <h1 className={styles.heading}>Smart Home</h1>
            <p className={styles.subtext}>
              {entities.length} devices · {onCount} active
            </p>
          </div>
          <div className={styles.topActions}>
            <input
              type="search"
              className={styles.searchInput}
              placeholder="Search rooms, lights, scenes..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div className={styles.groupToggle} role="group" aria-label="Grouping mode">
              <button
                type="button"
                className={styles.groupBtn + (groupMode === "room" ? " " + styles.groupBtnActive : "")}
                onClick={() => setGroupMode("room")}
              >
                By Room
              </button>
              <button
                type="button"
                className={styles.groupBtn + (groupMode === "type" ? " " + styles.groupBtnActive : "")}
                onClick={() => setGroupMode("type")}
              >
                By Type
              </button>
            </div>
            <button type="button" className={styles.refreshBtn} onClick={() => fetchStates()} disabled={loading}>
              {loading ? "Loading..." : "Refresh"}
            </button>
          </div>
        </div>

        {error && <div className={styles.errorBanner}>{error}</div>}

        {climates.length > 0 && (
          <section className={styles.climateGrid}>
            {climates.map((c) => {
              const target = c.target_temp ?? c.current_temp ?? 70;
              return (
                <div key={c.entity_id} className={styles.climateCard}>
                  <div className={styles.climateInfo}>
                    <span className={styles.climateLabel}>🌡️ {c.name}</span>
                    <div className={styles.climateTemps}>
                      <span className={styles.currentTemp}>
                        {c.current_temp !== null ? `${Math.round(c.current_temp)}°` : "—"}
                      </span>
                      <span className={styles.climateMeta}>
                        Target {c.target_temp !== null ? `${Math.round(c.target_temp)}°` : "—"} · {c.hvac_action || c.state}
                      </span>
                    </div>
                  </div>
                  <div className={styles.climateControls}>
                    <button
                      type="button"
                      className={styles.tempBtn}
                      onClick={() =>
                        callService("climate", "set_temperature", c.entity_id, { temperature: target - 1 })
                      }
                      aria-label="Decrease temperature"
                    >
                      −
                    </button>
                    <button
                      type="button"
                      className={styles.tempBtn}
                      onClick={() =>
                        callService("climate", "set_temperature", c.entity_id, { temperature: target + 1 })
                      }
                      aria-label="Increase temperature"
                    >
                      +
                    </button>
                    {c.hvac_modes && (
                      <div className={styles.modeGroup}>
                        {c.hvac_modes.map((m) => (
                          <button
                            key={m}
                            type="button"
                            className={styles.modeBtn + (c.state === m ? " " + styles.modeActive : "")}
                            onClick={() =>
                              callService("climate", "set_hvac_mode", c.entity_id, { hvac_mode: m })
                            }
                          >
                            {m.replace("_", "/")}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        )}

        <div className={styles.filterRow} role="tablist" aria-label="Device category filter">
          {(
            [
              ["all", "All Devices"],
              ["on", `Active (${onCount})`],
              ...(cameras.length > 0 ? [["camera", `📷 Cameras (${cameras.length})`] as [FilterKey, string]] : []),
              ["light", "Lights"],
              ["switch", "Switches"],
              ["scene", "✨ Scenes"],
              ["media_player", "Media"],
              ["other", "Fans / Vac"],
              ...(settingsCount > 0 ? [["settings", `⚙️ Settings (${settingsCount})`] as [FilterKey, string]] : [])
            ] as [FilterKey, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={styles.filterPill + (filter === key ? " " + styles.filterActive : "")}
              onClick={() => setFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {filter === "camera" ? (
          <div className={styles.cameraSection}>
            <div className={styles.cameraToolbar}>
              <span className={styles.subtext}>
                Live Google Nest WebRTC feeds ({cameras.length} cameras)
              </span>
              <button
                type="button"
                className={styles.refreshBtn}
                onClick={() => setStreamAllCams((v) => !v)}
              >
                {streamAllCams ? "⏹ Stop All Streams" : "▶ Stream All"}
              </button>
            </div>
            <div className={styles.cameraGrid}>
              {cameras.map((cam) => (
                <CameraCard
                  key={cam.entity_id}
                  entityId={cam.entity_id}
                  name={cam.name}
                  area={cam.area}
                  lastMotion={cam.last_motion}
                  autoStart={streamAllCams}
                />
              ))}
            </div>
          </div>
        ) : loading && entities.length === 0 ? (
          <p className={styles.emptyState}>Connecting to Home Assistant...</p>
        ) : groupedSections.length === 0 ? (
          <p className={styles.emptyState}>No matching devices.</p>
        ) : (
          <div className={styles.sectionsList}>
            {groupedSections.map((sec) => {
              const isCollapsed = Boolean(collapsed[sec.label]);
              return (
                <section key={sec.label} className={styles.groupSection}>
                  <div className={styles.groupHeader}>
                    <button
                      type="button"
                      className={styles.groupTitleBtn}
                      onClick={() => setCollapsed((prev) => ({ ...prev, [sec.label]: !prev[sec.label] }))}
                      aria-expanded={!isCollapsed}
                    >
                      <span className={styles.chevron}>{isCollapsed ? "▸" : "▾"}</span>
                      <span className={styles.groupTitle}>{sec.label}</span>
                      <span className={styles.groupCount}>
                        {sec.activeInGroup > 0 ? `${sec.activeInGroup} on · ` : ""}{sec.items.length}
                      </span>
                    </button>
                    {sec.activeInGroup > 0 && (
                      <button
                        type="button"
                        className={styles.allOffBtn}
                        onClick={() => turnOffRoom(sec.items)}
                      >
                        All Off
                      </button>
                    )}
                  </div>

                  {!isCollapsed && (
                    <div className={styles.deviceGrid}>
                      {sec.items.map((e) => {
                        const isOn = isEntityActive(e);
                        const isUnavailable = e.state === "unavailable";
                        const isBusy = Boolean(busyIds[e.entity_id]);
                        const isFlashed = flashId === e.entity_id;
                        const icon =
                          e.domain === "light"
                            ? "💡"
                            : e.domain === "switch"
                              ? "🔌"
                              : e.domain === "scene"
                                ? "✨"
                                : e.domain === "media_player"
                                  ? "📺"
                                  : e.domain === "vacuum"
                                    ? "🤖"
                                    : e.domain === "fan"
                                      ? "🌀"
                                      : "🏠";

                        const statusText = isFlashed && e.domain === "scene"
                          ? "Activated ✓"
                          : e.domain === "scene"
                            ? "Tap to run"
                            : e.domain === "light" && isOn && e.brightness_pct !== null
                              ? `On · ${e.brightness_pct}%`
                              : e.domain === "fan" && isOn && e.percentage !== null
                                ? `On · ${e.percentage}%`
                                : e.domain === "media_player" && e.media_title
                                  ? `${e.state} · ${e.media_title}`
                                  : e.state;

                        const fanSteps =
                          e.domain === "fan"
                            ? (e.percentage_step && e.percentage_step >= 20 && e.percentage_step <= 50
                                ? Array.from({ length: Math.round(100 / e.percentage_step) }, (_, idx) =>
                                    Math.min(100, (idx + 1) * e.percentage_step!)
                                  )
                                : [25, 50, 75, 100])
                            : [];

                        return (
                          <div
                            key={e.entity_id}
                            className={
                              styles.deviceCard +
                              (isOn ? " " + styles.deviceOn : "") +
                              (isUnavailable ? " " + styles.deviceUnavailable : "")
                            }
                          >
                            <button
                              type="button"
                              disabled={isUnavailable || isBusy}
                              onClick={() => handleCardAction(e)}
                              className={styles.deviceMainBtn}
                            >
                              <div className={styles.deviceTop}>
                                <span className={styles.deviceIcon}>{icon}</span>
                                <span className={styles.deviceTopRight}>
                                  <span className={styles.deviceStateBadge + (isOn ? " " + styles.badgeOn : "")}>
                                    {isBusy ? "Updating..." : statusText}
                                  </span>
                                  {e.domain === "light" && (e.supports_brightness || e.supports_color || e.supports_color_temp) && !isUnavailable && (
                                    <span
                                      role="button"
                                      tabIndex={0}
                                      className={styles.moreBtn}
                                      title="Light controls"
                                      onClick={(ev) => {
                                        ev.stopPropagation();
                                        setModalEntityId(e.entity_id);
                                      }}
                                      onKeyDown={(ev) => {
                                        if (ev.key === "Enter" || ev.key === " ") {
                                          ev.preventDefault();
                                          ev.stopPropagation();
                                          setModalEntityId(e.entity_id);
                                        }
                                      }}
                                    >
                                      ⋯
                                    </span>
                                  )}
                                </span>
                              </div>
                              <div className={styles.deviceName}>{e.name}</div>
                            </button>

                            {e.domain === "fan" && !isUnavailable && (
                              <div className={styles.fanSteps} role="group" aria-label={`${e.name} speed`}>
                                {fanSteps.map((pct) => {
                                  const activeStep = isOn && e.percentage === pct;
                                  return (
                                    <button
                                      key={pct}
                                      type="button"
                                      disabled={isBusy}
                                      className={styles.stepPill + (activeStep ? " " + styles.stepPillActive : "")}
                                      onClick={() =>
                                        callService("fan", "set_percentage", e.entity_id, { percentage: pct })
                                      }
                                    >
                                      {pct}%
                                    </button>
                                  );
                                })}
                              </div>
                            )}

                            {e.domain === "light" && e.supports_brightness && !isUnavailable && (
                              <div className={styles.sliderRow}>
                                <input
                                  type="range"
                                  min={1}
                                  max={100}
                                  value={isOn ? (e.brightness_pct ?? 100) : 0}
                                  aria-label={`${e.name} brightness`}
                                  className={styles.rangeSlider}
                                  onChange={(ev) => {
                                    const val = Number(ev.target.value);
                                    setEntities((prev) =>
                                      prev.map((item) =>
                                        item.entity_id === e.entity_id
                                          ? { ...item, state: "on", brightness_pct: val }
                                          : item
                                      )
                                    );
                                  }}
                                  onMouseUp={(ev) => {
                                    const val = Number((ev.target as HTMLInputElement).value);
                                    callService("light", "turn_on", e.entity_id, { brightness_pct: val });
                                  }}
                                  onTouchEnd={(ev) => {
                                    const val = Number((ev.target as HTMLInputElement).value);
                                    callService("light", "turn_on", e.entity_id, { brightness_pct: val });
                                  }}
                                />
                              </div>
                            )}

                            {(() => {
                              const childSegments = segmentsByParent.get(e.entity_id);
                              if (!childSegments || childSegments.length === 0) return null;
                              const isSegOpen = Boolean(expandedSegments[e.entity_id]);
                              return (
                                <div className={styles.segmentsWrap}>
                                  <button
                                    type="button"
                                    className={styles.segmentsToggle}
                                    onClick={() =>
                                      setExpandedSegments((prev) => ({
                                        ...prev,
                                        [e.entity_id]: !prev[e.entity_id]
                                      }))
                                    }
                                  >
                                    {childSegments.length} segments {isSegOpen ? "▾" : "▸"}
                                  </button>
                                  {isSegOpen && (
                                    <div className={styles.segmentsGrid}>
                                      {childSegments.map((seg, idx) => {
                                        const segOn = seg.state === "on";
                                        return (
                                          <button
                                            key={seg.entity_id}
                                            type="button"
                                            title={seg.name}
                                            className={styles.segPill + (segOn ? " " + styles.segPillOn : "")}
                                            onClick={() =>
                                              callService("light", segOn ? "turn_off" : "turn_on", seg.entity_id)
                                            }
                                          >
                                            S{idx + 1}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  )}
                                </div>
                              );
                            })()}

                            {e.domain === "media_player" && e.volume_pct !== null && !isUnavailable && (
                              <div className={styles.sliderRow}>
                                <span className={styles.sliderIcon}>🔊</span>
                                <input
                                  type="range"
                                  min={0}
                                  max={100}
                                  value={e.volume_pct}
                                  aria-label={`${e.name} volume`}
                                  className={styles.rangeSlider}
                                  onChange={(ev) => {
                                    const val = Number(ev.target.value);
                                    setEntities((prev) =>
                                      prev.map((item) =>
                                        item.entity_id === e.entity_id ? { ...item, volume_pct: val } : item
                                      )
                                    );
                                  }}
                                  onMouseUp={(ev) => {
                                    const val = Number((ev.target as HTMLInputElement).value);
                                    callService("media_player", "volume_set", e.entity_id, { volume_level: Number((val / 100).toFixed(2)) });
                                  }}
                                  onTouchEnd={(ev) => {
                                    const val = Number((ev.target as HTMLInputElement).value);
                                    callService("media_player", "volume_set", e.entity_id, { volume_level: Number((val / 100).toFixed(2)) });
                                  }}
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {modalEntity && (
        <DeviceControlModal
          entity={modalEntity}
          busy={Boolean(busyIds[modalEntity.entity_id])}
          childSegments={segmentsByParent.get(modalEntity.entity_id) || []}
          onCallService={callService}
          onClose={() => setModalEntityId(null)}
        />
      )}
    </main>
  );
};
