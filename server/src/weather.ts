/**
 * 跑步环境气象（气温、相对湿度、露点、风速）获取与热应激配速修正模块。
 *
 * 数据来源策略：
 *  1. Garmin 活动优先调用 Garmin 官方 `/activity-service/activity/{id}/weather`；
 *  2. COROS 活动（以及 Garmin 缺天气的记录）按起跑 GPS (lat, lon) + 起止时间 (start_ts, end_ts)
 *     反查 Open-Meteo 逐小时历史/近期气象（UTC 对齐，避免时区偏差）；
 *  3. 同一城市的多次历史跑步按 ~5km 网格与日期跨度合并批量查询，查完落库缓存，
 *     新同步活动实时联网补齐，已查过的历史活动直接读本地库。
 *  4. 室内运动（跑步机、室内骑行、泳池等）或无有效 GPS 的记录自动跳过。
 */

import { sqlite } from "./db/client.ts";

/** 室内运动编码：不抓取室外气象，也不做热修正 */
const INDOOR_SPORT_CODES = new Set<number>([
  101, // 室内跑
  201, // 室内骑
  300, // 泳池游泳
  400, // 室内有氧
  402, // 力量训练
  701, // 室内划船机
  800, // 室内单攀
  801, // 抱石
  901, // 跳绳
  902, // 爬楼
  903, // 椭圆机
  904, // 瑜伽
  905, // 普拉提
  906, // 拳击
  1000, // 羽毛球
  1001, // 乒乓球
]);

export function isIndoorSportType(sportType: number | null | undefined): boolean {
  if (sportType == null) return false;
  return INDOOR_SPORT_CODES.has(sportType);
}

export function hasValidCoords(lat: number | null | undefined, lon: number | null | undefined): boolean {
  if (lat == null || lon == null) return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001) return false;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
  return true;
}

export type WeatherSnapshot = {
  tempC: number | null;
  humidityPct: number | null;
  dewPointC: number | null;
  apparentTempC: number | null;
  windSpeedKmh: number | null;
  weatherCode: number | null;
  source: string;
};

/**
 * Magnus-Tetens 公式：根据气温 (°C) 和相对湿度 (%) 估算露点温度 (°C)。
 * 露点比单纯相对湿度更能准确反映“闷热 / 排汗蒸发受阻”的程度。
 */
export function computeDewPointC(tempC: number, humidityPct: number): number {
  const rh = Math.min(100, Math.max(1, humidityPct));
  const a = 17.625;
  const b = 243.04;
  const alpha = Math.log(rh / 100) + (a * tempC) / (b + tempC);
  const dp = (b * alpha) / (a - alpha);
  return Math.round(dp * 10) / 10;
}

export type HeatStressLevel = "cold" | "ideal" | "warm" | "hot" | "very_hot" | "extreme";

export type HeatImpact = {
  level: HeatStressLevel;
  labelZh: string;
  labelEn: string;
  /** 配速衰减百分比（正数表示因热应激变慢，如 3.2 表示约慢 3.2%） */
  penaltyPct: number;
  /** 在给定配速下折算的慢幅（秒/km），未提供配速时为 null */
  penaltySecPerKm: number | null;
  /** 折算回凉爽理想环境后的等效配速（秒/km），未提供配速时为 null */
  adjustedPaceSec: number | null;
  /** 综合热负荷指数 = Temp(°F) + DewPoint(°F) */
  combinedF: number;
  dewPointC: number;
};

function cToF(c: number): number {
  return (c * 9) / 5 + 32;
}

function lerp(x: number, x0: number, x1: number, y0: number, y1: number): number {
  if (x <= x0) return y0;
  if (x >= x1) return y1;
  return y0 + ((x - x0) / (x1 - x0)) * (y1 - y0);
}

/**
 * 基于「气温(°F) + 露点(°F)」的保守热应激与配速修正模型。
 *
 * 参考耐力跑常用的 Temp + Dew Point 衰减经验表（保守取值，避免过度补偿）：
 *  - <= 115°F（如 15°C + 10°C 露点）：理想舒适，0% 修正
 *  - 115 ~ 130°F：偏暖，0% -> 1.5%
 *  - 130 ~ 145°F：湿热，1.5% -> 3.5%
 *  - 145 ~ 160°F：酷热高湿，3.5% -> 6.0%
 *  - > 160°F：极端湿热，6.0% -> 8.5%（封顶）
 *  - 气温 <= 3°C：寒冷提示（<= 0°C 轻度 0.8% 保守修正）
 */
export function evaluateHeatImpact(
  tempC: number | null | undefined,
  humidityPct?: number | null,
  dewPointC?: number | null,
  paceSec?: number | null,
): HeatImpact | null {
  if (tempC == null || !Number.isFinite(tempC)) return null;

  const dpC =
    dewPointC != null && Number.isFinite(dewPointC)
      ? dewPointC
      : humidityPct != null && Number.isFinite(humidityPct)
        ? computeDewPointC(tempC, humidityPct)
        : Math.min(tempC, tempC - 4); // 无湿度时按中等干燥估算

  const combinedF = Math.round((cToF(tempC) + cToF(dpC)) * 10) / 10;

  let level: HeatStressLevel = "ideal";
  let labelZh = "气候舒适";
  let labelEn = "Ideal";
  let penaltyPct = 0;

  if (tempC <= 3) {
    level = "cold";
    labelZh = tempC <= 0 ? "严寒低温" : "寒冷偏凉";
    labelEn = tempC <= 0 ? "Freezing" : "Cold";
    penaltyPct = tempC <= 0 ? 0.8 : 0;
  } else if (combinedF <= 115) {
    level = "ideal";
    labelZh = "气候舒适";
    labelEn = "Ideal";
    penaltyPct = 0;
  } else if (combinedF <= 130) {
    level = "warm";
    labelZh = "体感偏暖";
    labelEn = "Warm";
    penaltyPct = lerp(combinedF, 115, 130, 0, 1.5);
  } else if (combinedF <= 145) {
    level = "hot";
    labelZh = "湿热明显";
    labelEn = "Hot & Humid";
    penaltyPct = lerp(combinedF, 130, 145, 1.5, 3.5);
  } else if (combinedF <= 160) {
    level = "very_hot";
    labelZh = "酷热高湿";
    labelEn = "Very Hot";
    penaltyPct = lerp(combinedF, 145, 160, 3.5, 6.0);
  } else {
    level = "extreme";
    labelZh = "极端湿热";
    labelEn = "Extreme Heat";
    penaltyPct = lerp(combinedF, 160, 175, 6.0, 8.5);
  }

  penaltyPct = Math.round(penaltyPct * 10) / 10;

  let adjustedPaceSec: number | null = null;
  let penaltySecPerKm: number | null = null;
  if (paceSec != null && Number.isFinite(paceSec) && paceSec > 0) {
    if (penaltyPct > 0) {
      adjustedPaceSec = Math.round((paceSec / (1 + penaltyPct / 100)) * 10) / 10;
      penaltySecPerKm = Math.round((paceSec - adjustedPaceSec) * 10) / 10;
    } else {
      adjustedPaceSec = paceSec;
      penaltySecPerKm = 0;
    }
  }

  return {
    level,
    labelZh,
    labelEn,
    penaltyPct,
    penaltySecPerKm,
    adjustedPaceSec,
    combinedF,
    dewPointC: Math.round(dpC * 10) / 10,
  };
}

/** 写入单条活动的天气数据 */
export function saveActivityWeather(labelId: string, w: WeatherSnapshot): void {
  const dp =
    w.dewPointC != null
      ? Math.round(w.dewPointC * 10) / 10
      : w.tempC != null && w.humidityPct != null
        ? computeDewPointC(w.tempC, w.humidityPct)
        : null;

  sqlite
    .query(`
      UPDATE activities
      SET temp_c = ?,
          humidity_pct = ?,
          dew_point_c = ?,
          apparent_temp_c = ?,
          wind_speed_kmh = ?,
          weather_code = ?,
          weather_source = ?,
          weather_fetched_at = unixepoch()
      WHERE label_id = ?
    `)
    .run(
      w.tempC != null ? Math.round(w.tempC * 10) / 10 : null,
      w.humidityPct != null ? Math.round(w.humidityPct) : null,
      dp,
      w.apparentTempC != null ? Math.round(w.apparentTempC * 10) / 10 : null,
      w.windSpeedKmh != null ? Math.round(w.windSpeedKmh * 10) / 10 : null,
      w.weatherCode ?? null,
      w.source,
      labelId,
    );
}

// ---------------- Open-Meteo 批量历史/近期气象反查 ----------------

type PendingWeatherRow = {
  label_id: string;
  sport_type: number;
  lat: number | null;
  lon: number | null;
  start_ts: number | null;
  end_ts: number | null;
  duration_sec: number | null;
  duplicate_of: string | null;
};

type OpenMeteoHourlyResponse = {
  hourly?: {
    time?: string[];
    temperature_2m?: (number | null)[];
    relative_humidity_2m?: (number | null)[];
    dew_point_2m?: (number | null)[];
    apparent_temperature?: (number | null)[];
    wind_speed_10m?: (number | null)[];
    weather_code?: (number | null)[];
  };
};

type HourlyIndexEntry = {
  tempC: number | null;
  humidityPct: number | null;
  dewPointC: number | null;
  apparentTempC: number | null;
  windSpeedKmh: number | null;
  weatherCode: number | null;
};

function utcDateStr(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString().slice(0, 10);
}

function utcHourKey(epochSec: number): string {
  // 对齐到整点 UTC: "YYYY-MM-DDTHH:00"
  return new Date(epochSec * 1000).toISOString().slice(0, 13) + ":00";
}

function avgNum(vals: (number | null | undefined)[]): number | null {
  const valid = vals.filter((v): v is number => v != null && Number.isFinite(v));
  if (valid.length === 0) return null;
  return valid.reduce((s, v) => s + v, 0) / valid.length;
}

async function fetchOpenMeteoRange(
  lat: number,
  lon: number,
  startDate: string,
  endDate: string,
  mode: "archive" | "forecast",
): Promise<Map<string, HourlyIndexEntry>> {
  const vars = "temperature_2m,relative_humidity_2m,dew_point_2m,apparent_temperature,wind_speed_10m,weather_code";
  const baseUrl =
    mode === "archive"
      ? "https://archive-api.open-meteo.com/v1/archive"
      : "https://api.open-meteo.com/v1/forecast";

  const params = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    hourly: vars,
    timezone: "GMT",
    wind_speed_unit: "kmh",
  });

  if (mode === "archive") {
    params.set("start_date", startDate);
    params.set("end_date", endDate);
  } else {
    // forecast 接口覆盖最近 7 天 + 今明两天，避免跨 UTC 零点漏掉刚跑完的活动
    params.set("past_days", "7");
    params.set("forecast_days", "2");
  }

  const res = await fetch(`${baseUrl}?${params.toString()}`, {
    signal: AbortSignal.timeout(12000),
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`Open-Meteo ${mode} HTTP ${res.status}`);
  }

  const json = (await res.json()) as OpenMeteoHourlyResponse;
  const h = json.hourly;
  const map = new Map<string, HourlyIndexEntry>();
  if (!h?.time || !Array.isArray(h.time)) return map;

  for (let i = 0; i < h.time.length; i++) {
    const key = h.time[i];
    if (!key) continue;
    map.set(key, {
      tempC: h.temperature_2m?.[i] ?? null,
      humidityPct: h.relative_humidity_2m?.[i] ?? null,
      dewPointC: h.dew_point_2m?.[i] ?? null,
      apparentTempC: h.apparent_temperature?.[i] ?? null,
      windSpeedKmh: h.wind_speed_10m?.[i] ?? null,
      weatherCode: h.weather_code?.[i] ?? null,
    });
  }
  return map;
}

function extractActivityWeatherFromHourly(
  hourlyMap: Map<string, HourlyIndexEntry>,
  startTs: number,
  endTs: number,
  source: string,
): WeatherSnapshot | null {
  const safeEnd = Math.max(startTs, endTs);
  // 覆盖起止时间的所有整点小时（长距离跨多小时自动取均值）
  const startHour = Math.floor(startTs / 3600) * 3600;
  const endHour = Math.floor(safeEnd / 3600) * 3600;
  const entries: HourlyIndexEntry[] = [];

  for (let t = startHour; t <= endHour && entries.length < 24; t += 3600) {
    const entry = hourlyMap.get(utcHourKey(t));
    if (entry && entry.tempC != null) {
      entries.push(entry);
    }
  }
  if (entries.length === 0) return null;

  const tempC = avgNum(entries.map((e) => e.tempC));
  if (tempC == null) return null;

  return {
    tempC,
    humidityPct: avgNum(entries.map((e) => e.humidityPct)),
    dewPointC: avgNum(entries.map((e) => e.dewPointC)),
    apparentTempC: avgNum(entries.map((e) => e.apparentTempC)),
    windSpeedKmh: avgNum(entries.map((e) => e.windSpeedKmh)),
    weatherCode: entries[0].weatherCode,
    source,
  };
}

export type WeatherBackfillResult = {
  totalChecked: number;
  updated: number;
  copiedFromPair: number;
  skippedIndoorOrNoGps: number;
  failed: number;
};

/**
 * 为缺失天气的室外活动批量补齐当时气温/湿度/露点。
 *
 * - 传 `labelIds` 时只检查指定活动（如刚同步的新记录）
 * - 不传时扫描库内所有未拉取天气的活动（最多 `limit` 条）
 * - 同城网格（~5km）自动合并请求，减少网络往返
 * - 任何网络异常均优雅降级，不抛出中断主同步
 */
export async function backfillMissingWeather(opts: {
  labelIds?: string[];
  limit?: number;
} = {}): Promise<WeatherBackfillResult> {
  const limit = opts.limit ?? 400;
  const result: WeatherBackfillResult = {
    totalChecked: 0,
    updated: 0,
    copiedFromPair: 0,
    skippedIndoorOrNoGps: 0,
    failed: 0,
  };

  let rows: PendingWeatherRow[] = [];
  if (opts.labelIds && opts.labelIds.length > 0) {
    const placeholders = opts.labelIds.map(() => "?").join(",");
    rows = sqlite
      .query(
        `SELECT label_id, sport_type, lat, lon, start_ts, end_ts, duration_sec, duplicate_of
         FROM activities
         WHERE temp_c IS NULL AND label_id IN (${placeholders})`,
      )
      .all(...opts.labelIds) as PendingWeatherRow[];
  } else {
    rows = sqlite
      .query(
        `SELECT label_id, sport_type, lat, lon, start_ts, end_ts, duration_sec, duplicate_of
         FROM activities
         WHERE temp_c IS NULL
         ORDER BY start_ts DESC
         LIMIT ?`,
      )
      .all(limit) as PendingWeatherRow[];
  }

  result.totalChecked = rows.length;
  if (rows.length === 0) return result;

  // 第一步：优先从双表同场记录（duplicate_of）复制已有天气，零网络请求
  const remaining: PendingWeatherRow[] = [];
  for (const row of rows) {
    if (isIndoorSportType(row.sport_type)) {
      result.skippedIndoorOrNoGps++;
      continue;
    }

    if (row.duplicate_of) {
      const pair = sqlite
        .query(
          `SELECT temp_c, humidity_pct, dew_point_c, apparent_temp_c, wind_speed_kmh, weather_code
           FROM activities WHERE label_id = ? AND temp_c IS NOT NULL`,
        )
        .get(row.duplicate_of) as
        | {
            temp_c: number;
            humidity_pct: number | null;
            dew_point_c: number | null;
            apparent_temp_c: number | null;
            wind_speed_kmh: number | null;
            weather_code: number | null;
          }
        | undefined;
      if (pair) {
        saveActivityWeather(row.label_id, {
          tempC: pair.temp_c,
          humidityPct: pair.humidity_pct,
          dewPointC: pair.dew_point_c,
          apparentTempC: pair.apparent_temp_c,
          windSpeedKmh: pair.wind_speed_kmh,
          weatherCode: pair.weather_code,
          source: "copied",
        });
        result.updated++;
        result.copiedFromPair++;
        continue;
      }
    }

    if (!hasValidCoords(row.lat, row.lon) || row.start_ts == null || row.start_ts <= 0) {
      result.skippedIndoorOrNoGps++;
      continue;
    }

    remaining.push(row);
  }

  if (remaining.length === 0) return result;

  // 第二步：按 (~5km 网格 + archive/forecast 模式) 分组批量查询 Open-Meteo
  const nowSec = Math.floor(Date.now() / 1000);
  const recentCutoffSec = nowSec - 5 * 86400; // 5 天内走 forecast，5 天前走 archive

  type BatchGroup = {
    gridLat: number;
    gridLon: number;
    mode: "archive" | "forecast";
    items: PendingWeatherRow[];
  };

  const groups = new Map<string, BatchGroup>();
  for (const row of remaining) {
    const gridLat = Math.round(row.lat! * 20) / 20; // 0.05° ≈ 5.5km
    const gridLon = Math.round(row.lon! * 20) / 20;
    const mode: "archive" | "forecast" = row.start_ts! >= recentCutoffSec ? "forecast" : "archive";
    const key = `${mode}|${gridLat.toFixed(2)}|${gridLon.toFixed(2)}`;
    let g = groups.get(key);
    if (!g) {
      g = { gridLat, gridLon, mode, items: [] };
      groups.set(key, g);
    }
    g.items.push(row);
  }

  for (const group of groups.values()) {
    // 按时间排序并把跨度超过 365 天的历史拆成子块，避免单次响应过大
    const sorted = [...group.items].sort((a, b) => a.start_ts! - b.start_ts!);
    const chunks: PendingWeatherRow[][] = [];

    if (group.mode === "forecast") {
      chunks.push(sorted);
    } else {
      let current: PendingWeatherRow[] = [];
      let chunkStart = 0;
      for (const item of sorted) {
        if (current.length === 0) {
          current.push(item);
          chunkStart = item.start_ts!;
        } else if (item.start_ts! - chunkStart > 350 * 86400) {
          chunks.push(current);
          current = [item];
          chunkStart = item.start_ts!;
        } else {
          current.push(item);
        }
      }
      if (current.length > 0) chunks.push(current);
    }

    for (const chunk of chunks) {
      const minTs = Math.min(...chunk.map((c) => c.start_ts!));
      const maxTs = Math.max(...chunk.map((c) => c.end_ts ?? c.start_ts! + (c.duration_sec ?? 3600)));
      const startDate = utcDateStr(minTs - 3600);
      const endDate = utcDateStr(Math.min(maxTs + 3600, nowSec));

      try {
        const hourlyMap = await fetchOpenMeteoRange(group.gridLat, group.gridLon, startDate, endDate, group.mode);
        const source = group.mode === "archive" ? "open-meteo" : "open-meteo-forecast";

        sqlite.transaction(() => {
          for (const item of chunk) {
            const endTs = item.end_ts ?? item.start_ts! + (item.duration_sec ?? 0);
            const snap = extractActivityWeatherFromHourly(hourlyMap, item.start_ts!, endTs, source);
            if (snap) {
              saveActivityWeather(item.label_id, snap);
              result.updated++;
            } else {
              result.failed++;
            }
          }
        })();
      } catch (err) {
        console.warn(`[Weather] Open-Meteo ${group.mode} 批量查询失败 (${group.gridLat},${group.gridLon}):`, (err as Error).message);
        result.failed += chunk.length;
      }

      // 礼貌间隔，避免触发免费接口限流
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  return result;
}

// ---------------- 文本描述与周期气候汇总（供 AI 分析 / 负荷监控 / 日常恢复 / 体能评估复用） ----------------

function fmtPaceMinSec(sec: number | null): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "—";
  const rounded = Math.round(sec);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")}`;
}

/** 单次活动的自然语言气象摘要（供 AI prompt 使用） */
export function describeWeatherForPrompt(
  tempC: number | null | undefined,
  humidityPct: number | null | undefined,
  dewPointC: number | null | undefined,
  windSpeedKmh: number | null | undefined,
  paceSec?: number | null,
): string | null {
  if (tempC == null || !Number.isFinite(tempC)) return null;
  const heat = evaluateHeatImpact(tempC, humidityPct, dewPointC, paceSec);
  const parts: string[] = [`气温 ${tempC.toFixed(1)}°C`];
  if (humidityPct != null) parts.push(`湿度 ${Math.round(humidityPct)}%`);
  if (heat) parts.push(`露点 ${heat.dewPointC.toFixed(1)}°C`);
  if (windSpeedKmh != null && windSpeedKmh > 0) parts.push(`风速 ${windSpeedKmh.toFixed(1)} km/h`);
  if (heat) {
    parts.push(`体感分级：${heat.labelZh}`);
    if (heat.penaltyPct > 0 && heat.adjustedPaceSec != null) {
      parts.push(`折算回凉爽标准天气的等效配速约 ${fmtPaceMinSec(heat.adjustedPaceSec)}/km（湿热/严寒拖慢约 ${heat.penaltyPct}% / ${heat.penaltySecPerKm}s/km）`);
    }
  }
  return parts.join("｜");
}

export type ClimateWindowSummary = {
  days: number;
  sampleCount: number;
  avgTempC: number | null;
  maxTempC: number | null;
  minTempC: number | null;
  avgHumidityPct: number | null;
  avgDewPointC: number | null;
  /** 湿热场次（level 为 hot / very_hot / extreme） */
  hotRunCount: number;
  /** 酷热/极端湿热场次 */
  severeHotRunCount: number;
  /** 严寒场次（tempC <= 3） */
  coldRunCount: number;
  /** 窗口内总湿热跑量 (km) */
  hotDistanceKm: number;
  /** 窗口内平均热衰减百分比 */
  avgHeatPenaltyPct: number;
  /** 综合热负荷风险等级 */
  heatRisk: "none" | "low" | "moderate" | "high";
  /** 面向负荷/恢复/体能页的中文简明建议 */
  loadAdviceZh: string;
  loadAdviceEn: string;
  recoveryAdviceZh: string;
  recoveryAdviceEn: string;
  /** 有氧效率对比（仅 30 天体能评估使用）：原始平均 EF vs 热修正平均 EF */
  rawEf: number | null;
  heatAdjustedEf: number | null;
  efSuppressionPct: number | null;
};

/**
 * 汇总近 N 天室外跑步的温湿度暴露、热疲劳风险与热修正有氧效率。
 * - 用于：训练负荷与伤病监控（近 7 天）、日常恢复（近 3 天）、体能评估（近 30 天）
 */
export function summarizeClimateWindow(days: number): ClimateWindowSummary {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  const cutoffStr = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;

  const rows = sqlite
    .query(`
      SELECT sport_type, distance_km, avg_pace_sec, avg_hr, temp_c, humidity_pct, dew_point_c
      FROM activities
      WHERE date_label >= ?
        AND (is_duplicate IS NULL OR is_duplicate = 0)
        AND temp_c IS NOT NULL
      ORDER BY date_label DESC
    `)
    .all(cutoffStr) as {
    sport_type: number;
    distance_km: number | null;
    avg_pace_sec: number | null;
    avg_hr: number | null;
    temp_c: number;
    humidity_pct: number | null;
    dew_point_c: number | null;
  }[];

  const outdoor = rows.filter((r) => !isIndoorSportType(r.sport_type));
  if (outdoor.length === 0) {
    return {
      days,
      sampleCount: 0,
      avgTempC: null,
      maxTempC: null,
      minTempC: null,
      avgHumidityPct: null,
      avgDewPointC: null,
      hotRunCount: 0,
      severeHotRunCount: 0,
      coldRunCount: 0,
      hotDistanceKm: 0,
      avgHeatPenaltyPct: 0,
      heatRisk: "none",
      loadAdviceZh: "",
      loadAdviceEn: "",
      recoveryAdviceZh: "",
      recoveryAdviceEn: "",
      rawEf: null,
      heatAdjustedEf: null,
      efSuppressionPct: null,
    };
  }

  let tempSum = 0;
  let maxTemp = -Infinity;
  let minTemp = Infinity;
  let humSum = 0;
  let humCount = 0;
  let dpSum = 0;
  let dpCount = 0;
  let hotRunCount = 0;
  let severeHotRunCount = 0;
  let coldRunCount = 0;
  let hotDistanceKm = 0;
  let penaltySum = 0;

  let rawEfSum = 0;
  let adjEfSum = 0;
  let efCount = 0;

  for (const r of outdoor) {
    tempSum += r.temp_c;
    if (r.temp_c > maxTemp) maxTemp = r.temp_c;
    if (r.temp_c < minTemp) minTemp = r.temp_c;
    if (r.humidity_pct != null) {
      humSum += r.humidity_pct;
      humCount++;
    }
    const heat = evaluateHeatImpact(r.temp_c, r.humidity_pct, r.dew_point_c, r.avg_pace_sec);
    if (heat) {
      dpSum += heat.dewPointC;
      dpCount++;
      penaltySum += heat.penaltyPct;
      if (heat.level === "hot" || heat.level === "very_hot" || heat.level === "extreme") {
        hotRunCount++;
        hotDistanceKm += r.distance_km ?? 0;
      }
      if (heat.level === "very_hot" || heat.level === "extreme") {
        severeHotRunCount++;
      }
      if (heat.level === "cold") {
        coldRunCount++;
      }
      if (
        r.avg_pace_sec != null &&
        r.avg_pace_sec > 0 &&
        r.avg_hr != null &&
        r.avg_hr > 80 &&
        heat.adjustedPaceSec != null &&
        heat.adjustedPaceSec > 0
      ) {
        // EF = 速度 (m/min) / 心率 (bpm)
        const rawEf = (1000 / (r.avg_pace_sec / 60)) / r.avg_hr;
        const adjEf = (1000 / (heat.adjustedPaceSec / 60)) / r.avg_hr;
        rawEfSum += rawEf;
        adjEfSum += adjEf;
        efCount++;
      }
    }
  }

  const avgTempC = Math.round((tempSum / outdoor.length) * 10) / 10;
  const avgHumidityPct = humCount > 0 ? Math.round(humSum / humCount) : null;
  const avgDewPointC = dpCount > 0 ? Math.round((dpSum / dpCount) * 10) / 10 : null;
  const avgHeatPenaltyPct = Math.round((penaltySum / outdoor.length) * 10) / 10;

  let heatRisk: ClimateWindowSummary["heatRisk"] = "none";
  if (severeHotRunCount >= 2 || (hotRunCount >= 3 && avgHeatPenaltyPct >= 3.0)) {
    heatRisk = "high";
  } else if (severeHotRunCount >= 1 || hotRunCount >= 2 || avgHeatPenaltyPct >= 1.5) {
    heatRisk = "moderate";
  } else if (hotRunCount >= 1 || avgHeatPenaltyPct >= 0.5) {
    heatRisk = "low";
  }

  let loadAdviceZh = `近 ${days} 天室外均值 ${avgTempC}°C${avgHumidityPct != null ? ` / 湿度 ${avgHumidityPct}%` : ""}，气候总体舒适，负荷监控无需额外热疲劳折算。`;
  let loadAdviceEn = `Past ${days}d outdoor avg ${avgTempC}°C${avgHumidityPct != null ? ` / ${avgHumidityPct}% RH` : ""}. Mild conditions with minimal heat-fatigue overhead.`;

  let recoveryAdviceZh = `近 ${days} 天室外均值 ${avgTempC}°C${avgHumidityPct != null ? ` / 湿度 ${avgHumidityPct}%` : ""}，排汗热应激较轻，按常规补水与睡眠节奏恢复即可。`;
  let recoveryAdviceEn = `Past ${days}d avg ${avgTempC}°C${avgHumidityPct != null ? ` / ${avgHumidityPct}% RH` : ""}. Normal hydration and sleep recovery suffice.`;

  if (heatRisk === "high") {
    loadAdviceZh = `近 ${days} 天出现 ${hotRunCount} 次湿热训练（其中 ${severeHotRunCount} 次酷热高湿，均温 ${avgTempC}°C），即使 ACWR 处于绿区，也存在显著热疲劳与脱水叠加风险，建议放宽配速目标并避免连续高强度堆量。`;
    loadAdviceEn = `${hotRunCount} hot/humid runs in past ${days}d (${severeHotRunCount} severe, avg ${avgTempC}°C). Elevated heat-fatigue & dehydration risk even if ACWR is green; ease pace targets.`;
    recoveryAdviceZh = `近 ${days} 天经历高湿热负荷（均温 ${avgTempC}°C / 湿度 ${avgHumidityPct ?? "—"}%），核心体温与电解质消耗显著增加。建议额外补充含钠电解质、监测次日晨起静息心率，必要时多留 12–24 小时恢复窗口。`;
    recoveryAdviceEn = `High heat exposure over past ${days}d (avg ${avgTempC}°C / ${avgHumidityPct ?? "—"}% RH). Prioritize sodium/electrolyte rehydration and monitor morning RHR.`;
  } else if (heatRisk === "moderate") {
    loadAdviceZh = `近 ${days} 天有 ${hotRunCount} 次湿热训练（均温 ${avgTempC}°C，热衰减均值约 ${avgHeatPenaltyPct}%），心率已包含部分热应激负荷，强度课请以心率/体感为准。`;
    loadAdviceEn = `${hotRunCount} hot/humid runs in past ${days}d (avg ${avgTempC}°C, ~${avgHeatPenaltyPct}% heat penalty). Heart-rate load already reflects heat stress; pace by HR/effort.`;
    recoveryAdviceZh = `近 ${days} 天存在一定湿热排汗负荷（均温 ${avgTempC}°C / 湿度 ${avgHumidityPct ?? "—"}%），跑后注意及时补液补盐，避免累积性轻度脱水抬高次日静息心率。`;
    recoveryAdviceEn = `Moderate heat/humidity load in past ${days}d (avg ${avgTempC}°C / ${avgHumidityPct ?? "—"}% RH). Rehydrate promptly post-run to prevent lingering RHR drift.`;
  } else if (coldRunCount > 0 && avgTempC <= 5) {
    loadAdviceZh = `近 ${days} 天偏寒冷（均温 ${avgTempC}°C，最低 ${minTemp.toFixed(1)}°C），低温下肌腱弹性下降，建议延长热身 5–10 分钟以降低拉伤风险。`;
    loadAdviceEn = `Cold conditions over past ${days}d (avg ${avgTempC}°C, min ${minTemp.toFixed(1)}°C). Extend warm-up by 5–10 min to reduce muscle/tendon strain risk.`;
    recoveryAdviceZh = `近 ${days} 天低温训练（均温 ${avgTempC}°C），跑后注意及时更换干衣保暖与下肢拉伸，减少受凉导致的 HRV 波动。`;
    recoveryAdviceEn = `Cold workouts in past ${days}d (avg ${avgTempC}°C). Change into dry warm layers promptly post-run to protect HRV and immunity.`;
  }

  const rawEf = efCount > 0 ? Math.round((rawEfSum / efCount) * 1000) / 1000 : null;
  const heatAdjustedEf = efCount > 0 ? Math.round((adjEfSum / efCount) * 1000) / 1000 : null;
  const efSuppressionPct =
    rawEf != null && heatAdjustedEf != null && heatAdjustedEf > 0
      ? Math.round(((heatAdjustedEf - rawEf) / heatAdjustedEf) * 1000) / 10
      : null;

  return {
    days,
    sampleCount: outdoor.length,
    avgTempC,
    maxTempC: Math.round(maxTemp * 10) / 10,
    minTempC: Math.round(minTemp * 10) / 10,
    avgHumidityPct,
    avgDewPointC,
    hotRunCount,
    severeHotRunCount,
    coldRunCount,
    hotDistanceKm: Math.round(hotDistanceKm * 10) / 10,
    avgHeatPenaltyPct,
    heatRisk,
    loadAdviceZh,
    loadAdviceEn,
    recoveryAdviceZh,
    recoveryAdviceEn,
    rawEf,
    heatAdjustedEf,
    efSuppressionPct,
  };
}
