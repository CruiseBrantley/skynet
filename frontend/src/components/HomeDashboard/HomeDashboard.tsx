import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import styles from "./HomeDashboard.module.css";
import { CameraCard } from "./CameraCard";
import { CameraFloorplan } from "./CameraFloorplan";
import { DeviceControlModal, type ModalHomeEntity } from "./DeviceControlModal";
import { HomeCommandDrawer, type HomeCommandProps } from "./HomeCommandDrawer";

interface HomeEntity extends ModalHomeEntity {
  current_temp: number | null;
  target_temp: number | null;
  hvac_action: string | null;
  hvac_modes: string[] | null;
  fan_mode?: string | null;
  fan_modes?: string[] | null;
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

const SETTINGS_SWITCH_RE = /(?:_led|_motion_sensor|_auto_off_enabled|_auto_update_enabled|_auto_upgrade|_mqtt_overlay|_api_usage|_fan_sleep_mode|_power_switch|_gradient_toggle|_dream_view_toggle|_do_not_disturb|_child_lock|_status_indicator_light|_dust_emptying|_mop_washing|_crossfade|_loudness|_night_sound|_speech_enhancement|_subwoofer_enabled|_surround_enabled|_surround_music_full_volume|_tv_autoplay|_ungroup_on_autoplay)$|^switch\.hue_bridge_automation_|^switch\..*adguard_home_/i;

function formatCountdown(isoStr: string | undefined, nowMs: number): string | null {
  if (!isoStr) return null;
  const targetMs = Date.parse(isoStr);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return null;
  const totalMins = Math.ceil(diffMs / 60000);
  if (totalMins < 60) return `${totalMins}m`;
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

function isSettingEntity(e: HomeEntity): boolean {
  return e.domain === "switch" && SETTINGS_SWITCH_RE.test(e.entity_id);
}

const DOMAIN_ORDER: Record<string, number> = {
  vehicle: 0,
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
  vehicle: "Vehicle",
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
  return e.state === "on" || e.state === "playing" || e.state === "cleaning" || e.state === "open" || e.state === "charging";
}

function kelvinToRgb(kelvin: number): [number, number, number] {
  const temp = Math.max(1000, Math.min(10000, kelvin)) / 100;
  let r: number;
  let g: number;
  let b: number;
  if (temp <= 66) {
    r = 255;
    g = Math.min(255, Math.max(0, 99.4708025861 * Math.log(temp) - 161.1195681661));
    b = temp <= 19 ? 0 : Math.min(255, Math.max(0, 138.5177312231 * Math.log(temp - 10) - 305.0447927307));
  } else {
    r = Math.min(255, Math.max(0, 329.698727446 * Math.pow(temp - 60, -0.1332047592)));
    g = Math.min(255, Math.max(0, 288.1221695283 * Math.pow(temp - 60, -0.0755148492)));
    b = 255;
  }
  return [Math.round(r), Math.round(g), Math.round(b)];
}

function getLightGlowRgb(e: HomeEntity, isOn: boolean): string | null {
  if (!isOn || e.domain !== "light") return null;
  if (Array.isArray(e.rgb_color) && e.rgb_color.length === 3) {
    const [r, g, b] = e.rgb_color.map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))));
    if (r + g + b > 0) return `${r}, ${g}, ${b}`;
  }
  if (typeof e.color_temp_kelvin === "number" && e.color_temp_kelvin > 0) {
    const [r, g, b] = kelvinToRgb(e.color_temp_kelvin);
    return `${r}, ${g}, ${b}`;
  }
  return null;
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

interface HomeDashboardProps {
  isOwner?: boolean;
  homeCommand?: HomeCommandProps;
}

export const HomeDashboard: React.FC<HomeDashboardProps> = ({ isOwner = false, homeCommand }) => {
  const [entities, setEntities] = useState<HomeEntity[]>([]);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [sseConnected, setSseConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>(getInitialFilter);
  const [groupMode, setGroupMode] = useState<GroupMode>(getInitialGroupMode);
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [expandedSegments, setExpandedSegments] = useState<Record<string, boolean>>({});
  const [cameraView, setCameraView] = useState<"map" | "grid">("map");
  const [streamAllCams, setStreamAllCams] = useState(false);
  const [modalEntityId, setModalEntityId] = useState<string | null>(null);
  const [draggingEntityId, setDraggingEntityId] = useState<string | null>(null);
  const [dropTargetRoom, setDropTargetRoom] = useState<string | null>(null);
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

  const fetchFavorites = useCallback(async () => {
    try {
      const res = await fetch("/api/chat/home/favorites", { credentials: "include", cache: "no-store" });
      const data = await res.json();
      if (res.ok && data.ok && Array.isArray(data.favorites)) {
        setFavorites(data.favorites);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  const toggleFavorite = useCallback((entityId: string) => {
    setFavorites((prev) => {
      const exists = prev.includes(entityId);
      const next = exists ? prev.filter((id) => id !== entityId) : [...prev, entityId];
      fetch("/api/chat/home/favorites", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ favorites: next })
      }).catch(() => {});
      return next;
    });
  }, []);

  useEffect(() => {
    fetchStates();
    fetchFavorites();

    // Real-time <50ms state updates via Home Assistant WebSocket -> SSE
    let es: EventSource | null = null;
    if (typeof EventSource !== "undefined") {
      es = new EventSource("/api/chat/home/stream");
      es.onopen = () => setSseConnected(true);
      es.onerror = () => setSseConnected(false);
      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "connected") {
            setSseConnected(true);
          } else if (msg.type === "state_changed" && msg.entity?.entity_id) {
            setEntities((prev) => {
              const idx = prev.findIndex((item) => item.entity_id === msg.entity.entity_id);
              if (idx === -1) return [...prev, msg.entity];
              const next = [...prev];
              // Preserve registry-derived metadata on single-entity SSE state updates
              next[idx] = {
                ...msg.entity,
                last_motion: msg.entity.last_motion ?? prev[idx].last_motion ?? null,
                platform: msg.entity.platform ?? prev[idx].platform ?? null,
                remote_entity_id: msg.entity.remote_entity_id ?? prev[idx].remote_entity_id ?? null,
                companions: msg.entity.companions ?? prev[idx].companions ?? null,
                telemetry: msg.entity.telemetry ?? prev[idx].telemetry ?? null
              };
              return next;
            });
          } else if (msg.type === "telemetry_changed") {
            fetchStates(true);
          } else if (msg.type === "camera_motion" && msg.entity_id && msg.last_motion) {
            setEntities((prev) =>
              prev.map((item) =>
                item.entity_id === msg.entity_id ? { ...item, last_motion: msg.last_motion } : item
              )
            );
          }
        } catch {
          // ignore malformed SSE frame
        }
      };
    }

    // Slow 60s safety-net refresh (SSE handles real-time updates)
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") fetchStates(true);
    }, 60000);
    const onVisible = () => {
      if (document.visibilityState === "visible") fetchStates(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (es) es.close();
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      pendingTimers.current.forEach((t) => window.clearTimeout(t));
    };
  }, [fetchStates, fetchFavorites]);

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
        if (domain === "number" || /emporia|refrigerator|fridge|washer|dryer/i.test(entityId)) {
          scheduleConfirmRefresh(4000);
          scheduleConfirmRefresh(8000);
        }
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

  const vehicles = useMemo(
    () => entities.filter((e) => e.domain === "vehicle" && Boolean(e.vehicle)),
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
      if (e.domain === "climate" || e.domain === "camera" || e.domain === "vehicle") return false;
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
      // Auto-hide idle/off Google Cast speakers, displays, and speaker groups in All view
      // (they reappear automatically when playing/paused, or anytime in the Media tab / Search)
      if (
        filter === "all" &&
        !q &&
        e.domain === "media_player" &&
        e.platform === "cast" &&
        e.state !== "playing" &&
        e.state !== "paused"
      ) {
        return false;
      }
      if (filter === "on" && !isEntityActive(e)) return false;
      if (filter === "light" && e.domain !== "light") return false;
      if (filter === "switch" && e.domain !== "switch") return false;
      if (filter === "scene" && e.domain !== "scene") return false;
      if (filter === "media_player" && e.domain !== "media_player") return false;
      if (filter === "other" && !["vehicle", "fan", "vacuum", "cover", "lock"].includes(e.domain)) return false;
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
    const isFridge = e.domain === "switch" && /refrigerator|fridge/i.test(e.entity_id);
    const isEvCharger =
      e.domain === "switch" &&
      (/emporia|ev_charger|evse/i.test(e.entity_id) || Boolean(e.telemetry?.current_limit_entity_id));
    if (e.domain === "vehicle" || e.domain === "media_player" || e.domain === "vacuum" || e.domain === "fan" || isFridge || isEvCharger) {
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

  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

  const favoriteEntities = useMemo(() => {
    const byId = new Map(entities.map((e) => [e.entity_id, e]));
    return favorites
      .map((id) => byId.get(id))
      .filter((e): e is HomeEntity => Boolean(e && e.domain !== "climate" && e.domain !== "camera"));
  }, [entities, favorites]);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of entities) {
      const k = `${e.domain}:${e.name.toLowerCase()}`;
      counts.set(k, (counts.get(k) || 0) + 1);
    }
    const dups = new Set<string>();
    for (const [k, c] of counts.entries()) {
      if (c > 1) dups.add(k);
    }
    return dups;
  }, [entities]);

  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const hasActiveTimers = useMemo(
    () => entities.some((e) => Boolean(e.telemetry?.remaining_at || e.telemetry?.delayed_start_at)),
    [entities]
  );

  useEffect(() => {
    if (!hasActiveTimers) return;
    setNowMs(Date.now());
    const t = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(t);
  }, [hasActiveTimers]);

  const modalEntity = useMemo(
    () => (modalEntityId ? entities.find((e) => e.entity_id === modalEntityId) || null : null),
    [modalEntityId, entities]
  );

  const assignEntityArea = useCallback(
    async (entityId: string, targetRoomLabel: string) => {
      const targetArea = targetRoomLabel === "Other" ? null : targetRoomLabel;
      const existing = entities.find((item) => item.entity_id === entityId);
      if (!existing || (existing.area || null) === targetArea) return;
      const previousArea = existing.area || null;

      // Optimistic move in UI
      setEntities((prev) =>
        prev.map((item) => (item.entity_id === entityId ? { ...item, area: targetArea } : item))
      );
      try {
        const res = await fetch("/api/chat/home/assign-area", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "include",
          body: JSON.stringify({ entity_id: entityId, area_name: targetArea })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        setError(null);
      } catch (err) {
        // Revert optimistic move on failure
        setEntities((prev) =>
          prev.map((item) => (item.entity_id === entityId ? { ...item, area: previousArea } : item))
        );
        setError(err instanceof Error ? err.message : "Failed to move device in Home Assistant.");
      }
    },
    [entities]
  );

  const renderDeviceCard = (e: HomeEntity, keyPrefix = "") => {
    const t = e.telemetry || null;
    const isApplianceActive = Boolean(t?.remaining_at || (t?.cycle_status && e.domain === "switch"));
    const isOn = isEntityActive(e) || isApplianceActive;
    const isUnavailable = e.state === "unavailable";
    const isBusy = Boolean(busyIds[e.entity_id]);
    const isFlashed = flashId === e.entity_id;
    const isPinned = favoriteSet.has(e.entity_id);
    const isFridge = /refrigerator|fridge/i.test(e.entity_id);
    const isEvCharger =
      e.domain === "switch" &&
      (/emporia|ev_charger|evse/i.test(e.entity_id) || Boolean(t?.current_limit_entity_id));
    const isWasher = /washer/i.test(e.entity_id);
    const isDryer = /dryer/i.test(e.entity_id);
    const icon =
      e.domain === "vehicle"
        ? "🚗"
        : isEvCharger
          ? "⚡"
        : isFridge
          ? "🧊"
          : isWasher
            ? "🫧"
            : isDryer
              ? "🌬️"
              : e.domain === "light"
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

    const remainingText = formatCountdown(t?.remaining_at, nowMs);
    const delayedText = !remainingText ? formatCountdown(t?.delayed_start_at, nowMs) : null;
    const fridgeTempText =
      t && (t.fridge_temp !== undefined || t.freezer_temp !== undefined)
        ? [
            t.fridge_temp !== undefined ? `${t.fridge_temp}°F` : null,
            t.freezer_temp !== undefined ? `${t.freezer_temp}°F` : null
          ]
            .filter(Boolean)
            .join(" · ")
        : null;

    const vacProgressText =
      e.domain === "vacuum" && e.state === "cleaning"
        ? [
            t?.current_room ? `Cleaning ${t.current_room}` : "Cleaning",
            t?.progress_pct ? `${t.progress_pct}%` : null,
            t?.cleaning_time_min ? `${t.cleaning_time_min}m` : null
          ]
            .filter(Boolean)
            .join(" · ")
        : null;

    const evStatusText = isEvCharger
      ? t?.power_w !== undefined && t.power_w >= 50
        ? `${t.power_w >= 1000 ? `${(t.power_w / 1000).toFixed(1)} kW` : `${t.power_w} W`}`
        : [t?.cycle_status || (e.state === "on" ? "Ready" : "Paused"), t?.current_limit_a ? `${t.current_limit_a}A` : null]
            .filter(Boolean)
            .join(" · ")
      : null;

    const statusText = isFlashed && e.domain === "scene"
      ? "Activated ✓"
      : e.domain === "vehicle"
        ? (e.state === "charging"
            ? `⚡ ${e.battery_pct !== null ? `${Math.round(e.battery_pct)}%` : "Charging"}`
            : `${e.state}${e.battery_pct !== null ? ` · ${Math.round(e.battery_pct)}%` : ""}`)
        : e.domain === "scene"
        ? "Tap to run"
        : isEvCharger && evStatusText
          ? evStatusText
          : isFridge && fridgeTempText
            ? (e.state === "on" ? `Express · ${fridgeTempText}` : fridgeTempText)
            : (isWasher || isDryer) && t?.cycle_status
              ? t.cycle_status
              : vacProgressText
                ? vacProgressText
                : e.domain === "vacuum" && e.battery_pct !== null
                  ? `${e.state} · ${e.battery_pct}%`
                  : e.domain === "light" && isOn && e.brightness_pct !== null
                    ? `On · ${e.brightness_pct}%`
                    : e.domain === "fan" && isOn && e.percentage !== null
                      ? `On · ${e.percentage}%`
                      : e.domain === "media_player" && e.media_title
                        ? `${e.state} · ${e.media_title}`
                        : e.state;

    const displayName = isFridge
      ? "Refrigerator"
      : isEvCharger
        ? `${e.name} EV Charger`
        : isWasher
          ? "Washer"
          : isDryer
            ? "Dryer"
            : e.name;

    const fanSteps =
      e.domain === "fan"
        ? (e.percentage_step && e.percentage_step >= 20 && e.percentage_step <= 50
            ? Array.from({ length: Math.round(100 / e.percentage_step) }, (_, idx) =>
                Math.min(100, (idx + 1) * e.percentage_step!)
              )
            : [25, 50, 75, 100])
        : [];

    const lightRgb = getLightGlowRgb(e, isOn);
    const canDrag = isOwner && groupMode === "room" && keyPrefix === "";
    const isDragging = draggingEntityId === e.entity_id && keyPrefix === "";

    return (
      <div
        key={`${keyPrefix}${e.entity_id}`}
        draggable={canDrag}
        onDragStart={
          canDrag
            ? (ev) => {
                setDraggingEntityId(e.entity_id);
                ev.dataTransfer.setData("text/plain", e.entity_id);
                ev.dataTransfer.effectAllowed = "move";
              }
            : undefined
        }
        onDragEnd={
          canDrag
            ? () => {
                setDraggingEntityId(null);
                setDropTargetRoom(null);
              }
            : undefined
        }
        className={
          styles.deviceCard +
          (isOn ? " " + styles.deviceOn : "") +
          (isBusy ? " " + styles.deviceBusy : "") +
          (isUnavailable ? " " + styles.deviceUnavailable : "") +
          (canDrag ? " " + styles.deviceDraggable : "") +
          (isDragging ? " " + styles.deviceDragging : "")
        }
        style={lightRgb ? ({ "--light-rgb": lightRgb } as React.CSSProperties) : undefined}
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
              <span
                className={
                  styles.deviceStateBadge +
                  (isOn ? " " + styles.badgeOn : "") +
                  (isBusy ? " " + styles.badgeBusy : "")
                }
              >
                {isBusy ? (
                  <>
                    <span className={styles.btnSpinner} aria-hidden="true" /> Updating…
                  </>
                ) : (
                  statusText
                )}
              </span>
              {isOwner && (
                <span
                  role="button"
                  tabIndex={0}
                  className={styles.pinBtn + (isPinned ? " " + styles.pinBtnActive : "")}
                  title={isPinned ? "Unpin from Favorites" : "Pin to Favorites"}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    toggleFavorite(e.entity_id);
                  }}
                  onKeyDown={(ev) => {
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      ev.stopPropagation();
                      toggleFavorite(e.entity_id);
                    }
                  }}
                >
                  {isPinned ? "★" : "☆"}
                </span>
              )}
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
          <div className={styles.deviceName}>{displayName}</div>
          {e.platform && duplicateNames.has(`${e.domain}:${e.name.toLowerCase()}`) && (
            <div className={styles.devicePlatformTag}>
              {e.platform === "androidtv_remote"
                ? "Remote"
                : e.platform === "cast"
                  ? "Cast"
                  : e.platform.replace(/_/g, " ")}
            </div>
          )}
          {(remainingText ||
            delayedText ||
            ((isWasher || isDryer) && t?.cycle_status && /^(end|complete|finished|done)$/i.test(t.cycle_status)) ||
            ((isWasher || isDryer) && t?.energy_today_kwh !== undefined && t.energy_today_kwh > 0) ||
            (e.domain === "media_player" && e.state !== "off" && !e.media_title && (e.app_name || e.source)) ||
            (t?.active_modes && t.active_modes.length > 0) ||
            (t?.alerts && t.alerts.length > 0)) && (
            <div className={styles.telemetryRow}>
              {(isWasher || isDryer) && t?.cycle_status && /^(end|complete|finished|done)$/i.test(t.cycle_status) && (
                <span className={styles.telemetryDone}>✓ Done</span>
              )}
              {remainingText && <span className={styles.telemetryTimer}>⏱ {remainingText} left</span>}
              {delayedText && <span className={styles.telemetryTimer}>⏱ Starts in {delayedText}</span>}
              {(isWasher || isDryer) && t?.energy_today_kwh !== undefined && t.energy_today_kwh > 0 && (
                <span className={styles.telemetryChip}>⚡ {t.energy_today_kwh} kWh</span>
              )}
              {e.domain === "media_player" && e.state !== "off" && !e.media_title && (e.app_name || e.source) && (
                <span className={styles.telemetryChip}>{e.app_name || e.source}</span>
              )}
              {t?.active_modes?.map((mode) => (
                <span key={mode} className={styles.telemetryChip}>{mode}</span>
              ))}
              {t?.alerts?.map((al) => (
                <span
                  key={al.label}
                  className={al.severity === "error" ? styles.telemetryAlertError : styles.telemetryAlertWarn}
                >
                  {al.severity === "error" ? "🚨" : "⚠"} {al.label}
                </span>
              ))}
            </div>
          )}
        </button>

        {isEvCharger && !isUnavailable && (
          <>
            {t?.current_limit_entity_id && (
              <div className={styles.fanSteps} role="group" aria-label={`${displayName} amp limit`}>
                {[16, 24, 32, 40]
                  .filter((a) => a >= (t.current_limit_min ?? 6) && a <= (t.current_limit_max ?? 40))
                  .map((amps) => {
                    const activeAmp = t.current_limit_a === amps;
                    return (
                      <button
                        key={amps}
                        type="button"
                        disabled={isBusy}
                        className={styles.stepPill + (activeAmp ? " " + styles.stepPillActive : "")}
                        onClick={() => callService("number", "set_value", t.current_limit_entity_id!, { value: amps })}
                      >
                        {amps}A
                      </button>
                    );
                  })}
              </div>
            )}
            <div className={styles.evCardActions}>
              <button
                type="button"
                disabled={isBusy}
                className={
                  styles.stepPill +
                  (e.state === "on" ? " " + styles.stepPillActive : "") +
                  (isBusy ? " " + styles.btnPending : "")
                }
                onClick={() => callService("switch", e.state === "on" ? "turn_off" : "turn_on", e.entity_id)}
              >
                {isBusy ? (
                  <>
                    <span className={styles.btnSpinner} aria-hidden="true" /> Updating…
                  </>
                ) : e.state === "on" ? (
                  "⏸ Pause Charging"
                ) : (
                  "⚡ Enable Charging"
                )}
              </button>
            </div>
          </>
        )}

        {e.domain === "vacuum" && !isUnavailable && (() => {
          const litterBtn = e.companions?.find((c) => c.domain === "button" && /litter/i.test(c.entity_id));
          const isCleaning = e.state === "cleaning";
          return (
            <div className={styles.fanSteps} role="group" aria-label={`${e.name} quick controls`}>
              <button
                type="button"
                disabled={isBusy}
                className={styles.stepPill + (isCleaning ? " " + styles.stepPillActive : "")}
                onClick={() => callService("vacuum", isCleaning ? "pause" : "start", e.entity_id)}
              >
                {isCleaning ? "⏸ Pause" : "▶ Clean"}
              </button>
              <button
                type="button"
                disabled={isBusy}
                className={styles.stepPill}
                onClick={() => callService("vacuum", "return_to_base", e.entity_id)}
              >
                ⌂ Dock
              </button>
              {litterBtn && !isCleaning && (
                <button
                  type="button"
                  disabled={isBusy}
                  className={styles.stepPill}
                  onClick={() => callService("button", "press", litterBtn.entity_id)}
                >
                  🧹 Litter
                </button>
              )}
            </div>
          );
        })()}

        {e.domain === "vehicle" && e.vehicle && (
          <div className={styles.vehicleCardMeta}>
            <div className={styles.vehicleCardStats}>
              {e.vehicle.range_mi !== null && <span>{e.vehicle.range_mi} mi</span>}
              {e.vehicle.inside_temp !== null && <span>{e.vehicle.inside_temp}°F</span>}
              {e.vehicle.locked !== null && <span>{e.vehicle.locked ? "🔒" : "🔓"}</span>}
              {e.vehicle.charger_power_kw !== null && e.state === "charging" && (
                <span>{e.vehicle.charger_power_kw} kW</span>
              )}
            </div>
            {e.battery_pct !== null && (
              <div className={styles.volMeterTrack}>
                <div
                  className={styles.vehicleBattFill + (e.state === "charging" ? " " + styles.vehicleBattCharging : "")}
                  style={{ width: `${Math.max(0, Math.min(100, e.battery_pct))}%` }}
                />
              </div>
            )}
          </div>
        )}

        {e.domain === "fan" && !isUnavailable && (
          <div className={styles.fanSteps} role="group" aria-label={`${e.name} speed`}>
            <button
              type="button"
              disabled={isBusy}
              className={styles.stepPill + (!isOn ? " " + styles.stepPillOffActive : "")}
              onClick={() => callService("fan", "turn_off", e.entity_id)}
            >
              Off
            </button>
            {fanSteps.map((pct) => {
              const activeStep = isOn && e.percentage === pct;
              return (
                <button
                  key={pct}
                  type="button"
                  disabled={isBusy}
                  title={`${pct}%`}
                  className={styles.stepPill + (activeStep ? " " + styles.stepPillActive : "")}
                  onClick={() => callService("fan", "set_percentage", e.entity_id, { percentage: pct })}
                >
                  {pct}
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
                    item.entity_id === e.entity_id ? { ...item, state: "on", brightness_pct: val } : item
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
            {e.supports_color_temp && (
              <div className={styles.inlineTempDots} role="group" aria-label={`${e.name} color temperature`}>
                {[
                  { label: "Warm (2700K)", k: 2700, hex: "#ffb86c" },
                  { label: "Neutral (4000K)", k: 4000, hex: "#fff1dc" },
                  { label: "Cool (5500K)", k: 5500, hex: "#cfe2ff" }
                ].map((preset) => {
                  const clampedK = Math.max(e.min_kelvin ?? 2000, Math.min(e.max_kelvin ?? 6500, preset.k));
                  return (
                    <button
                      key={preset.k}
                      type="button"
                      disabled={isBusy}
                      title={preset.label}
                      aria-label={preset.label}
                      className={styles.inlineTempDot}
                      style={{ background: preset.hex }}
                      onClick={() => callService("light", "turn_on", e.entity_id, { color_temp_kelvin: clampedK })}
                    />
                  );
                })}
              </div>
            )}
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
                        onClick={() => callService("light", segOn ? "turn_off" : "turn_on", seg.entity_id)}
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

        {e.domain === "media_player" && !isUnavailable && (() => {
          const nightSwitch = e.companions?.find((c) => c.domain === "switch" && c.entity_id.endsWith("_night_sound"));
          const showTransport = e.state === "playing" || e.state === "paused";
          if (!showTransport && !nightSwitch) return null;
          return (
            <div className={styles.fanSteps} role="group" aria-label={`${e.name} playback`}>
              {showTransport && (
                <>
                  <button
                    type="button"
                    disabled={isBusy}
                    className={styles.stepPill}
                    title="Previous"
                    onClick={() => callService("media_player", "media_previous_track", e.entity_id)}
                  >
                    ⏮
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    className={styles.stepPill + (e.state === "playing" ? " " + styles.stepPillActive : "")}
                    title={e.state === "playing" ? "Pause" : "Play"}
                    onClick={() => callService("media_player", "media_play_pause", e.entity_id)}
                  >
                    {e.state === "playing" ? "⏸" : "▶"}
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    className={styles.stepPill}
                    title="Next"
                    onClick={() => callService("media_player", "media_next_track", e.entity_id)}
                  >
                    ⏭
                  </button>
                </>
              )}
              {nightSwitch && (
                <button
                  type="button"
                  disabled={isBusy}
                  className={styles.stepPill + (nightSwitch.state === "on" ? " " + styles.stepPillActive : "")}
                  title="Toggle Sonos Night Sound"
                  onClick={() =>
                    callService("switch", nightSwitch.state === "on" ? "turn_off" : "turn_on", nightSwitch.entity_id)
                  }
                >
                  🌙 Night
                </button>
              )}
            </div>
          );
        })()}

        {e.domain === "media_player" && e.volume_pct !== null && !isUnavailable && (
          <div className={styles.volStepperRow}>
            <button
              type="button"
              disabled={isBusy || e.volume_pct <= 0}
              className={styles.volStepBtn}
              aria-label={`Decrease ${e.name} volume`}
              onClick={() => {
                const next = Math.max(0, e.volume_pct! - 1);
                callService("media_player", "volume_set", e.entity_id, {
                  volume_level: Number((next / 100).toFixed(2))
                });
              }}
            >
              −
            </button>
            <div className={styles.volMeterWrap} title={`Volume ${e.volume_pct}%`}>
              <span className={styles.volMeterLabel}>
                {e.is_volume_muted ? "🔇" : "🔊"} {e.volume_pct}%
              </span>
              <div className={styles.volMeterTrack}>
                <div className={styles.volMeterFill} style={{ width: `${e.volume_pct}%` }} />
              </div>
            </div>
            <button
              type="button"
              disabled={isBusy || e.volume_pct >= 100}
              className={styles.volStepBtn}
              aria-label={`Increase ${e.name} volume`}
              onClick={() => {
                const next = Math.min(100, e.volume_pct! + 1);
                callService("media_player", "volume_set", e.entity_id, {
                  volume_level: Number((next / 100).toFixed(2))
                });
              }}
            >
              +
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={styles.wrapper}>
      <main className={styles.container}>
        <div className={styles.inner}>
          <div className={styles.topBar}>
            <div>
              <h1 className={styles.heading}>Smart Home</h1>
              <p className={styles.subtext}>
                {sseConnected && <span className={styles.liveSyncDot} title="Real-time WebSocket sync active" />}
                {sseConnected ? "Live · " : ""}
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

        {(climates.length > 0 || vehicles.length > 0) && (
          <section className={styles.climateGrid}>
            {climates.map((c) => {
              const target = c.target_temp ?? c.current_temp ?? 70;
              const fanTimerText = formatCountdown(c.telemetry?.remaining_at, nowMs);
              const humidity = c.telemetry?.humidity_pct;
              const isClimateBusy = Boolean(busyIds[c.entity_id]);
              return (
                <div key={c.entity_id} className={styles.climateCard + (isClimateBusy ? " " + styles.deviceBusy : "")}>
                  <div className={styles.climateInfo}>
                    <span className={styles.climateLabel}>🌡️ {c.name}</span>
                    <div className={styles.climateTemps}>
                      <span className={styles.currentTemp}>
                        {c.current_temp !== null ? `${Math.round(c.current_temp)}°` : "—"}
                      </span>
                      <span className={styles.climateMeta}>
                        {isClimateBusy ? (
                          <>
                            <span className={styles.btnSpinner} aria-hidden="true" /> Updating…
                          </>
                        ) : (
                          <>
                            Target {c.target_temp !== null ? `${Math.round(c.target_temp)}°` : "—"} · {c.hvac_action || c.state}
                            {humidity !== undefined ? ` · ${humidity}% RH` : ""}
                          </>
                        )}
                      </span>
                      {fanTimerText && (
                        <span className={styles.telemetryTimer}>⏱ Fan {fanTimerText} left</span>
                      )}
                    </div>
                  </div>
                  <div className={styles.climateControls}>
                    <button
                      type="button"
                      disabled={isClimateBusy}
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
                      disabled={isClimateBusy}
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
                            disabled={isClimateBusy}
                            className={styles.modeBtn + (c.state === m ? " " + styles.modeActive : "")}
                            onClick={() =>
                              callService("climate", "set_hvac_mode", c.entity_id, { hvac_mode: m })
                            }
                          >
                            {m.replace("_", "/")}
                          </button>
                        ))}
                        {c.fan_modes?.includes("on") && (
                          <button
                            type="button"
                            disabled={isClimateBusy}
                            className={styles.modeBtn + (c.fan_mode === "on" ? " " + styles.modeActive : "")}
                            title="Run HVAC fan circulation (15 min)"
                            onClick={() =>
                              callService("climate", "set_fan_mode", c.entity_id, {
                                fan_mode: c.fan_mode === "on" ? "off" : "on"
                              })
                            }
                          >
                            🌀 Fan
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}

            {vehicles.map((veh) => {
              const v = veh.vehicle!;
              const mainLock = v.locks.find((l) => /[._]lock$/.test(l.entity_id) && !/cable/i.test(l.entity_id));
              const cableLock = v.locks.find((l) => /charge_cable_lock/i.test(l.entity_id));
              const trunkCover = v.covers.find((cv) => /[._]trunk$/i.test(cv.entity_id));
              const sentrySw = v.switches.find((sw) => /sentry_mode/i.test(sw.entity_id));
              const isLocked = mainLock ? mainLock.state === "locked" : v.locked;
              const isClimateOn = Boolean(v.climate && v.climate.state !== "off");
              const isSentryOn = sentrySw?.state === "on";
              const isTrunkOpen = trunkCover?.state === "open";
              const isCharging = veh.state === "charging";

              return (
                <div key={veh.entity_id} className={styles.vehicleHeroCard}>
                  <button
                    type="button"
                    className={styles.vehicleHeroTop}
                    onClick={() => setModalEntityId(veh.entity_id)}
                  >
                    <div className={styles.vehicleHeroTitleRow}>
                      <span className={styles.climateLabel}>🚗 {veh.name}</span>
                      <span className={styles.vehicleMorePill}>All Controls ▸</span>
                    </div>
                    <div className={styles.climateTemps}>
                      <span className={styles.currentTemp}>
                        {veh.battery_pct !== null ? `${Math.round(veh.battery_pct)}%` : "—"}
                      </span>
                      <span className={styles.climateMeta}>
                        {[
                          v.range_mi !== null ? `${v.range_mi} mi` : null,
                          isCharging
                            ? `⚡ ${v.charger_power_kw ?? 0} kW`
                            : (v.online ? "Online" : "Asleep"),
                          v.inside_temp !== null ? `${v.inside_temp}° cabin` : null
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </div>
                    {veh.battery_pct !== null && (
                      <div className={styles.volMeterTrack}>
                        <div
                          className={styles.vehicleBattFill + (isCharging ? " " + styles.vehicleBattCharging : "")}
                          style={{ width: `${Math.max(0, Math.min(100, veh.battery_pct))}%` }}
                        />
                      </div>
                    )}
                  </button>

                  <div className={styles.vehicleHeroActions}>
                    {mainLock && (
                      <button
                        type="button"
                        disabled={Boolean(busyIds[mainLock.entity_id])}
                        className={styles.vehicleQuickBtn + (isLocked ? " " + styles.vehicleQuickBtnActive : "")}
                        onClick={() =>
                          callService("lock", isLocked ? "unlock" : "lock", mainLock.entity_id)
                        }
                      >
                        {isLocked ? "🔒 Locked" : "🔓 Unlocked"}
                      </button>
                    )}

                    {cableLock && v.plugged_in && (
                      <button
                        type="button"
                        disabled={Boolean(busyIds[cableLock.entity_id])}
                        className={styles.vehicleQuickBtn}
                        onClick={() => callService("lock", "unlock", cableLock.entity_id)}
                        title="Unlock charge port cable"
                      >
                        🔌 Unlock Cable
                      </button>
                    )}

                    {v.climate && (
                      <button
                        type="button"
                        disabled={Boolean(busyIds[v.climate.entity_id])}
                        className={styles.vehicleQuickBtn + (isClimateOn ? " " + styles.vehicleQuickBtnActive : "")}
                        onClick={() =>
                          callService("climate", isClimateOn ? "turn_off" : "turn_on", v.climate!.entity_id)
                        }
                      >
                        ❄️ {isClimateOn ? `${Math.round(v.climate.target_temp)}°` : "Climate"}
                      </button>
                    )}

                    {trunkCover && (
                      <button
                        type="button"
                        disabled={Boolean(busyIds[trunkCover.entity_id])}
                        className={styles.vehicleQuickBtn + (isTrunkOpen ? " " + styles.vehicleQuickBtnActive : "")}
                        onClick={() =>
                          callService("cover", isTrunkOpen ? "close_cover" : "open_cover", trunkCover.entity_id)
                        }
                      >
                        📦 {isTrunkOpen ? "Close Trunk" : "Trunk"}
                      </button>
                    )}

                    {sentrySw && (
                      <button
                        type="button"
                        disabled={Boolean(busyIds[sentrySw.entity_id])}
                        className={styles.vehicleQuickBtn + (isSentryOn ? " " + styles.vehicleQuickBtnActive : "")}
                        onClick={() =>
                          callService("switch", isSentryOn ? "turn_off" : "turn_on", sentrySw.entity_id)
                        }
                      >
                        🛡 Sentry
                      </button>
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

        {filter === "all" && !search.trim() && favoriteEntities.length > 0 && (
          <section className={styles.groupSection}>
            <div className={styles.groupHeader}>
              <div className={styles.groupTitleBtn}>
                <span className={styles.groupTitle}>★ Favorites</span>
                <span className={styles.groupCount}>{favoriteEntities.length}</span>
              </div>
            </div>
            <div className={styles.deviceGrid}>
              {favoriteEntities.map((e) => renderDeviceCard(e, "fav-"))}
            </div>
          </section>
        )}

        {filter === "camera" ? (
          <div className={styles.cameraSection}>
            <div className={styles.cameraToolbar}>
              <div className={styles.groupToggle} role="group" aria-label="Camera view mode">
                <button
                  type="button"
                  className={styles.groupBtn + (cameraView === "map" ? " " + styles.groupBtnActive : "")}
                  onClick={() => {
                    setCameraView("map");
                    setStreamAllCams(false);
                  }}
                >
                  🗺️ Map
                </button>
                <button
                  type="button"
                  className={styles.groupBtn + (cameraView === "grid" ? " " + styles.groupBtnActive : "")}
                  onClick={() => setCameraView("grid")}
                >
                  ⊞ Grid
                </button>
              </div>
              {cameraView === "grid" ? (
                <button
                  type="button"
                  className={styles.refreshBtn}
                  onClick={() => setStreamAllCams((v) => !v)}
                >
                  {streamAllCams ? "⏹ Stop All Streams" : "▶ Stream All"}
                </button>
              ) : (
                <span className={styles.subtext}>
                  {cameras.length} Nest cameras
                </span>
              )}
            </div>
            {cameraView === "map" ? (
              <CameraFloorplan cameras={cameras} canEditPins={isOwner} />
            ) : (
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
            )}
          </div>
        ) : loading && entities.length === 0 ? (
          <p className={styles.emptyState}>Connecting to Home Assistant...</p>
        ) : groupedSections.length === 0 ? (
          <p className={styles.emptyState}>No matching devices.</p>
        ) : (
          <div className={styles.sectionsList}>
            {groupedSections.map((sec) => {
              const isCollapsed = Boolean(collapsed[sec.label]);
              const canDropHere = isOwner && groupMode === "room" && Boolean(draggingEntityId);
              const isDropTarget = canDropHere && dropTargetRoom === sec.label;
              return (
                <section
                  key={sec.label}
                  className={styles.groupSection + (isDropTarget ? " " + styles.groupDropTarget : "")}
                  onDragOver={
                    isOwner && groupMode === "room"
                      ? (ev) => {
                          ev.preventDefault();
                          ev.dataTransfer.dropEffect = "move";
                          if (dropTargetRoom !== sec.label) setDropTargetRoom(sec.label);
                        }
                      : undefined
                  }
                  onDragLeave={
                    isOwner && groupMode === "room"
                      ? (ev) => {
                          if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) {
                            setDropTargetRoom((prev) => (prev === sec.label ? null : prev));
                          }
                        }
                      : undefined
                  }
                  onDrop={
                    isOwner && groupMode === "room"
                      ? (ev) => {
                          ev.preventDefault();
                          const droppedId = ev.dataTransfer.getData("text/plain") || draggingEntityId;
                          setDraggingEntityId(null);
                          setDropTargetRoom(null);
                          if (droppedId) assignEntityArea(droppedId, sec.label);
                        }
                      : undefined
                  }
                >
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
                      {isDropTarget && <span className={styles.dropHint}>Drop to move here</span>}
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
                      {sec.items.map((e) => renderDeviceCard(e))}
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

      {homeCommand && <HomeCommandDrawer {...homeCommand} />}
    </div>
  );
};
