import { EMBEDDED_DIST } from "./embedded-dist.ts";
import { Elysia } from "elysia";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { APP_VERSION } from "./version.ts";
import { db, sqlite } from "./db/client.ts";
import {
  aiReports, aiSessionReports, aiSettings, aiWeekReports, activities, activityDetails, dailyHealth, fitness,
  heartRate, laps, races, recovery, sleep, stress, syncLog, trainingLoad, users,
  aiCoachProfiles, aiCoachPlans, aiCoachWorkouts, aiCoachReviews,
} from "./db/schema.ts";
import { computeAthleteBaseline } from "./ai/coach/baseline.ts";
import { generateTwoWeekRollingPlan } from "./ai/coach/generator.ts";
import { executeWeeklyReview, syncWorkoutsWithActivities } from "./ai/coach/reviewer.ts";
import { SERVER_HOST, SERVER_PORT, WEB_ORIGIN } from "./config.ts";
import { ageFromBirthday, buildSessions, hrZoneOptions, hrZones, loadSeries, monthlyVolume, paceHrScatter, sessionLaps, weeklyVolume } from "./analytics.ts";
import {
  computeUnifiedTrimp,
  detectActivityConflicts,
  getActivityConflicts,
  resolveActivityConflict,
  getMockTestDataInfo,
  cleanMockTestData,
} from "./conflicts.ts";
import { syncAll, type SyncProgress } from "./coros/sync.ts";
import { saveSportTypeCodes, sportSettingsPayload } from "./sports/types.ts";
import { backfillAltitude, fitQuotaStatus, followState, startFollow, stopFollow } from "./auto-sync.ts";
import { backfillMissingWeather, evaluateHeatImpact, isIndoorSportType, summarizeClimateWindow } from "./weather.ts";
import {
  buildRaceProfile,
  createRace,
  deleteRace,
  getRace,
  listRaces,
  updateRace,
} from "./race-service.ts";
import { buildBriefing, setAnchorExclusion } from "./race-briefing.ts";
import { COARSE_SPACING_M, pickForDisplay } from "./gpx.ts";
import { parseRouteFile, routeSourceNote } from "./route-file.ts";
import "./workflow/steps.ts";
import {
  describeSteps,
  isRunning,
  loadConfig,
  loadLastRun,
  runWorkflow,
  saveConfig,
  type WorkflowConfig,
} from "./workflow/engine.ts";
import {
  analyzeActivity,
  analyzeSession,
  callModel,
  detectProviderId,
  getAiConfig,
  getAiProviderPreset,
  getAllAiProviderPresets,
  saveAiConfig,
  saveAiProviderPreset,
} from "./ai/provider.ts";
import { analyzeWeek, normalizeWeekStart } from "./ai/week.ts";
import { buildReport } from "./prediction/pipeline.ts";
import { analyzeRacePrep, marathonPrep } from "./prediction/prep.ts";
import {
  cancelAuthFlow,
  disconnectAuth,
  getAuthStatus,
  openExternalUrl,
  resolveAccountMismatch,
  startAuthFlow,
} from "./coros/auth-service.ts";
import {
  connectGarmin,
  disconnectGarmin,
  getGarminAuthStatus,
  getGarminMultiAuthStatus,
} from "./garmin/auth.ts";
import {
  getGarminSyncProgress,
  syncGarminActivities,
} from "./garmin/sync.ts";
import {
  getGarminHealthList,
  seedMockGarminHealthData,
  syncGarminHealth,
} from "./garmin/health.ts";
import { registry } from "./providers/index.ts";
import { closeCurrentDatabase, switchProfileDatabase } from "./db/client.ts";
import {
  checkLatestRelease,
  detectRegion,
  fetchUpdateManifest,
  getPreferredRoute,
  setPreferredRoute,
  startInstallerDownload,
  getInstallerDownloadProgress,
  cancelInstallerDownload,
  launchInstaller,
  openContainingFolder,
} from "./updater.ts";
import {
  createNewProfile,
  deleteProfile,
  getActiveProfileId,
  getProfileDbPath,
  listProfileMetas,
  ROOT_DATA_DIR,
  setActiveProfileId,
  updateProfileMeta,
  wipeAllLocalData,
} from "./profile-manager.ts";
import {
  getLanStatus,
  isLanEnabled,
  isLoopbackAddress,
  setLanEnabled,
} from "./lan-service.ts";

const one = <T>(rows: T[]) => rows[0] ?? null;

/**
 * 快速同步的并发锁与全局进度跟踪。
 * 用模块级变量而不是 Elysia 的 state：单进程够用，且不依赖框架内部 API。
 */
let syncInFlight = false;
let activeSyncProgress: SyncProgress = {
  active: false,
  phase: "idle",
  current: 0,
  total: 0,
  percent: 0,
  message: "空闲",
  updatedAt: Date.now(),
};

function updateSyncProgress(patch: Partial<SyncProgress>) {
  activeSyncProgress = {
    ...activeSyncProgress,
    ...patch,
    updatedAt: Date.now(),
  };
}

function getStaticMimeType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".svg")) return "image/svg+xml; charset=utf-8";
  if (filePath.endsWith(".png")) return "image/png";
  if (filePath.endsWith(".jpg") || filePath.endsWith(".jpeg")) return "image/jpeg";
  if (filePath.endsWith(".ico")) return "image/x-icon";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

async function saveProfileHandler(body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>;
  let row = one(db.select().from(users).all());
  if (!row) {
    sqlite.query("INSERT INTO users (nickname) VALUES ('跑者')").run();
    row = one(db.select().from(users).all());
  }
  if (!row) {
    return new Response(JSON.stringify({ error: "初始化用户档案失败" }), { status: 500 });
  }

  const parseNum = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };

  // 1. 身体基础指标校验
  let validBirthday: string | null = row.birthday;
  if (b.birthday !== undefined) {
    if (b.birthday === null || b.birthday === "") {
      validBirthday = null;
    } else {
      const bStr = String(b.birthday).trim();
      const bDate = new Date(bStr);
      if (Number.isNaN(bDate.getTime())) {
        return new Response(JSON.stringify({ error: "出生日期格式无效，请填写类似 1995-05-20" }), { status: 400 });
      }
      const age = Math.floor((Date.now() - bDate.getTime()) / (365.25 * 86400000));
      if (age < 5 || age > 120) {
        return new Response(JSON.stringify({ error: "出生日期计算的年龄超出合理范围 (5-120 岁)" }), { status: 400 });
      }
      validBirthday = bStr;
    }
  }

  let validGender: string | null = row.gender;
  if (b.gender !== undefined) {
    const g = String(b.gender || "").trim().toLowerCase();
    validGender = g === "male" || g === "female" ? g : null;
  }

  let validHeight: number | null = row.heightCm;
  if (b.heightCm !== undefined) {
    const h = parseNum(b.heightCm);
    if (Number.isNaN(h)) {
      return new Response(JSON.stringify({ error: "身高必须为有效数字" }), { status: 400 });
    }
    if (h !== null && (h < 50 || h > 250)) {
      return new Response(JSON.stringify({ error: "身高需在 50–250 cm 之间" }), { status: 400 });
    }
    validHeight = h !== null ? Math.round(h * 10) / 10 : null;
  }

  let validWeight: number | null = row.weightKg;
  if (b.weightKg !== undefined) {
    const w = parseNum(b.weightKg);
    if (Number.isNaN(w)) {
      return new Response(JSON.stringify({ error: "体重必须为有效数字" }), { status: 400 });
    }
    if (w !== null && (w < 25 || w > 250)) {
      return new Response(JSON.stringify({ error: "体重需在 25–250 kg 之间" }), { status: 400 });
    }
    validWeight = w !== null ? Math.round(w * 10) / 10 : null;
  }

  // 2. 心率指标校验
  const maxHr = b.maxHr !== undefined ? (b.maxHr === null || b.maxHr === "" ? null : Math.round(Number(b.maxHr))) : row.maxHr;
  const restingHr = b.restingHr !== undefined ? (b.restingHr === null || b.restingHr === "" ? null : Math.round(Number(b.restingHr))) : row.restingHr;

  if (Number.isNaN(maxHr) || Number.isNaN(restingHr)) {
    return new Response(JSON.stringify({ error: "心率必须是有效数字，或留空表示自动推算" }), { status: 400 });
  }
  if (maxHr !== null && (maxHr < 60 || maxHr > 230)) {
    return new Response(JSON.stringify({ error: "最大心率需在 60–230 bpm 之间（留空表示自动推算）" }), { status: 400 });
  }
  if (restingHr !== null && (restingHr < 25 || restingHr > 120)) {
    return new Response(JSON.stringify({ error: "静息心率需在 25–120 bpm 之间（留空表示自动推算）" }), { status: 400 });
  }

  const effMax = maxHr ?? 200;
  const effRest = restingHr ?? 55;
  if (effMax - effRest < 30) {
    return new Response(
      JSON.stringify({ error: `最大心率 ${effMax} 与静息心率 ${effRest} 差距太小，无法划分心率区间` }),
      { status: 400 },
    );
  }

  const hrCalcMode = b.hrCalcMode === "custom" ? "custom" : (b.hrCalcMode === "auto" ? "auto" : (row.hrCalcMode ?? "auto"));
  let customHrZonesStr: string | null = null;

  if (hrCalcMode === "custom" && b.customHrZones !== undefined) {
    const cz = b.customHrZones;
    if (!Array.isArray(cz) || cz.length < 5) {
      return new Response(JSON.stringify({ error: "自定义心率模式需填写全部 5 个区间" }), { status: 400 });
    }
    const validatedZones: Array<{ zone: string; label: string; hrLo: number; hrHi: number | null }> = [];
    const DEFAULT_ZONE_NAMES = [
      { zone: "Z1", label: "有氧耐力" },
      { zone: "Z2", label: "有氧动力" },
      { zone: "Z3", label: "乳酸阈" },
      { zone: "Z4", label: "速度耐力" },
      { zone: "Z5", label: "无氧动力" },
    ];
    for (let i = 0; i < 5; i++) {
      const item = cz[i];
      const lo = parseNum(item?.hrLo);
      const hi = parseNum(item?.hrHi);
      if (lo === null || Number.isNaN(lo)) {
        return new Response(
          JSON.stringify({ error: `第 ${i + 1} 区间（${DEFAULT_ZONE_NAMES[i].label}）必须填写有效的心率下限` }),
          { status: 400 },
        );
      }
      if (lo < 40 || lo > 240) {
        return new Response(JSON.stringify({ error: `第 ${i + 1} 区间心率需在 40–240 bpm 之间` }), { status: 400 });
      }
      if (i < 4) {
        if (hi === null || Number.isNaN(hi)) {
          return new Response(
            JSON.stringify({ error: `第 ${i + 1} 区间（${DEFAULT_ZONE_NAMES[i].label}）必须填写有效的心率上限` }),
            { status: 400 },
          );
        }
        if (hi < 40 || hi > 240) {
          return new Response(JSON.stringify({ error: `第 ${i + 1} 区间上限需在 40–240 bpm 之间` }), { status: 400 });
        }
        if (lo >= hi) {
          return new Response(JSON.stringify({ error: `第 ${i + 1} 区间下限 (${lo}) 必须小于上限 (${hi})` }), { status: 400 });
        }
      } else {
        if (hi !== null && !Number.isNaN(hi) && (hi <= lo || hi > 250)) {
          return new Response(JSON.stringify({ error: `第 5 区间若设置上限，必须大于下限 (${lo}) 且不超过 250` }), { status: 400 });
        }
      }
      if (i > 0 && lo < validatedZones[i - 1].hrLo) {
        return new Response(
          JSON.stringify({ error: `第 ${i + 1} 区间起点 (${lo}) 不能低于前一个区间起点 (${validatedZones[i - 1].hrLo})` }),
          { status: 400 },
        );
      }
      validatedZones.push({
        zone: DEFAULT_ZONE_NAMES[i].zone,
        label: String(item?.label || DEFAULT_ZONE_NAMES[i].label),
        hrLo: Math.round(lo),
        hrHi: hi !== null && !Number.isNaN(hi) ? Math.round(hi) : null,
      });
    }
    customHrZonesStr = JSON.stringify(validatedZones);
  } else if (Array.isArray(b.customHrZones)) {
    try {
      customHrZonesStr = JSON.stringify(b.customHrZones);
    } catch {}
  }

  // 3. 提交持久化
  const updatePayload: Record<string, any> = {
    maxHr,
    restingHr,
    hrCalcMode,
    birthday: validBirthday,
    gender: validGender,
    heightCm: validHeight,
    weightKg: validWeight,
  };
  if (customHrZonesStr !== null) {
    updatePayload.customHrZones = customHrZonesStr;
  }

  db.update(users).set(updatePayload).run();

  const updated = one(db.select().from(users).all());
  const age = ageFromBirthday(updated?.birthday ?? null);
  const z = hrZones([], hrZoneOptions(age));
  return {
    ...updated,
    age,
    effectiveZones: z?.zones ?? [],
    observedMaxHr: z?.maxHr ?? null,
    hrMethod: z?.method ?? "五区间心率法",
  };
}

/** 严格校验跨域请求来源（Origin），阻断恶意第三方网站跨源调用本地 API */
function isOriginAllowed(origin: string | null, request: Request): boolean {
  if (!origin) return false;
  try {
    const originUrl = new URL(origin);
    const originHost = originUrl.host.toLowerCase();

    // 1. 同源检查（同 Host 访问直接放行）
    const requestHost = request.headers.get("host")?.toLowerCase();
    if (requestHost && originHost === requestHost) {
      return true;
    }

    // 2. 本地开发前端源、默认端口及 Tauri 客户端自定义协议
    const allowedExactOrigins = new Set([
      "http://localhost:43124",
      "http://127.0.0.1:43124",
      "http://localhost:43125",
      "http://127.0.0.1:43125",
      "tauri://localhost",
      "http://tauri.localhost",
      "https://tauri.localhost",
    ]);
    if (WEB_ORIGIN) {
      allowedExactOrigins.add(WEB_ORIGIN.replace(/\/+$/, "").toLowerCase());
    }
    const cleanOrigin = origin.replace(/\/+$/, "").toLowerCase();
    if (allowedExactOrigins.has(cleanOrigin)) {
      return true;
    }

    // 3. 局域网访问已开启时，允许私有局域网 IP 来源访问
    if (isLanEnabled()) {
      const hostname = originUrl.hostname.toLowerCase();
      const isPrivateLanIp =
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
        /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
        /^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname);
      if (isPrivateLanIp && (originUrl.port === String(SERVER_PORT) || originUrl.port === "43125")) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

const app = new Elysia()
  .onError(({ code, error, path }) => {
    console.error(`[Elysia Error] ${code} on ${path}:`, error);
  })
  .onRequest(({ request, set }) => {
    const origin = request.headers.get("origin");
    const allowed = origin ? isOriginAllowed(origin, request) : false;
    if (origin && allowed) {
      set.headers["Access-Control-Allow-Origin"] = origin;
      set.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
      set.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    }
    if (request.method === "OPTIONS") {
      if (!origin || !allowed) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": origin,
          "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        },
      });
    }

    // 局域网访问控制：若局域网访问未开启，严格拦截所有非回环设备请求
    const clientIp = (app as any).server?.requestIP?.(request)?.address;
    if (clientIp && !isLoopbackAddress(clientIp) && !isLanEnabled()) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) {
        return new Response(
          JSON.stringify({
            error: "LAN_DISABLED",
            message: "局域网访问未开启。为保护隐私，请在电脑端【系统设置】中开启「允许局域网设备访问」。",
          }),
          {
            status: 403,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              ...(origin && allowed ? { "Access-Control-Allow-Origin": origin } : {}),
            },
          }
        );
      }

      // 网页直接请求时返回友好的引导提示页面
      const blockedHtml = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <title>PaceCraft - 局域网访问提示</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f1115; color: #f1f5f9; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; box-sizing: border-box; }
    .card { max-width: 440px; width: 100%; background: #1a1d24; border: 1px solid rgba(255,255,255,0.08); border-radius: 16px; padding: 28px; box-shadow: 0 20px 40px rgba(0,0,0,0.4); text-align: center; }
    .icon { font-size: 40px; margin-bottom: 12px; }
    h2 { margin: 0 0 10px; font-size: 20px; color: #f8fafc; font-weight: 600; }
    p { margin: 8px 0; font-size: 14px; line-height: 1.6; color: #94a3b8; text-align: left; }
    .step-box { background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.06); border-radius: 10px; padding: 12px 14px; margin: 16px 0; text-align: left; }
    .btn { display: inline-block; width: 100%; box-sizing: border-box; padding: 12px; background: #3b82f6; color: #fff; text-decoration: none; border-radius: 8px; font-size: 15px; font-weight: 500; cursor: pointer; border: none; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">🔒</div>
    <h2>局域网访问尚未开启</h2>
    <p>为保护您的跑步与生理健康数据隐私，PaceCraft 默认仅允许电脑本机访问。</p>
    <div class="step-box">
      <div style="color: #cbd5e1; font-weight: 600; font-size: 14px; margin-bottom: 4px;">💡 如何开启？</div>
      <div style="font-size: 13px; color: #94a3b8; line-height: 1.5;">请在电脑端的 PaceCraft 软件中进入<strong>【系统设置】</strong>➔ 找到<strong>「局域网访问与手机端」</strong>卡片，开启「允许局域网设备访问」开关即可。</div>
    </div>
    <button class="btn" onclick="location.reload()">已在电脑开启，点击刷新</button>
  </div>
</body>
</html>`;
      return new Response(blockedHtml, {
        status: 403,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
  })
  /** 局域网共享与手机 PWA */
  .get("/api/lan/status", () => {
    return getLanStatus();
  })
  .post("/api/lan/toggle", ({ body, request }) => {
    const clientIp = (app as any).server?.requestIP?.(request)?.address;
    if (clientIp && !isLoopbackAddress(clientIp)) {
      return new Response(JSON.stringify({ error: "安全保护：仅允许在电脑本机切换局域网开关" }), {
        status: 403,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }
    const enabled = Boolean((body as any)?.enabled);
    return setLanEnabled(enabled);
  })
  /** 软件自动更新与网络线路检测 */
  .get("/api/updater/check", async ({ query }) => {
    const curVer = (query as any)?.currentVersion || APP_VERSION;
    const channel = (query as any)?.channel;
    const force = (query as any)?.force === "true" || (query as any)?.force === "1";
    const platform = (query as any)?.platform;
    const result = await checkLatestRelease(curVer, channel, force, platform);
    return result;
  })
  .get("/api/updater/region", async () => {
    const region = await detectRegion();
    return {
      ...region,
      preferredRoute: getPreferredRoute(),
    };
  })
  .post("/api/updater/route", ({ body }) => {
    const route = (body as any)?.route;
    if (route === "auto" || route === "proxy" || route === "direct") {
      setPreferredRoute(route);
      return { ok: true, preferredRoute: route };
    }
    return new Response(JSON.stringify({ error: "无效的线路选项" }), { status: 400 });
  })
  .post("/api/updater/download-installer", async ({ body }) => {
    try {
      const { url, fileName, platform, force } = (body || {}) as {
        url?: string;
        fileName?: string;
        platform?: "windows" | "macos" | "linux";
        force?: boolean;
      };
      const state = await startInstallerDownload({ url, fileName, platform, force });
      return { ok: true, ...state };
    } catch (e: any) {
      return new Response(JSON.stringify({ ok: false, error: e?.message || "启动下载失败" }), { status: 500 });
    }
  })
  .get("/api/updater/download-progress", () => {
    return getInstallerDownloadProgress();
  })
  .post("/api/updater/cancel-download", () => {
    const ok = cancelInstallerDownload();
    return { ok };
  })
  .post("/api/updater/run-installer", ({ body }) => {
    const { filePath } = (body || {}) as { filePath?: string };
    const res = launchInstaller(filePath);
    if (!res.ok) {
      return new Response(JSON.stringify({ ok: false, error: res.message }), { status: 400 });
    }
    return { ok: true };
  })
  .post("/api/updater/open-dir", ({ body }) => {
    const { filePath } = (body || {}) as { filePath?: string };
    const res = openContainingFolder(filePath);
    if (!res.ok) {
      return new Response(JSON.stringify({ ok: false, error: res.message }), { status: 400 });
    }
    return { ok: true };
  })
  .get("/api/updater/latest.json", async ({ query }) => {
    const channel = (query as any)?.channel;
    const res = await fetchUpdateManifest(channel);
    if (res.status === 200 && res.data) {
      return new Response(JSON.stringify(res.data), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    // 尚未发布带签名的 Release 时优雅返回 204 No Content
    return new Response(null, { status: 204 });
  })
  .get("/api/status", () => {
    const activeId = getActiveProfileId();
    const currentMeta = listProfileMetas().find((m) => m.id === activeId);
    return {
      version: APP_VERSION,
      profile: {
        id: activeId,
        name: currentMeta?.name ?? "默认跑友",
        nickname: currentMeta?.nickname ?? null,
      },
      counts: {
        activities: db.select().from(activities).all().length,
        laps: db.select().from(laps).all().length,
        loadDays: db.select().from(trainingLoad).all().length,
        healthDays: db.select().from(dailyHealth).all().length,
        sleepDays: db.select().from(sleep).all().length,
      },
      lastSync: one(db.select().from(syncLog).orderBy(desc(syncLog.startedAt)).limit(1).all()),
      latestActivityDate: one(db.select({ d: activities.dateLabel }).from(activities).orderBy(desc(activities.date)).limit(1).all())?.d ?? null,
      aiConfigured: getAiConfig() !== null,
      auth: getAuthStatus(),
      garminAuth: getGarminMultiAuthStatus(),
    };
  })

  /** 跑友档案（Profile）管理 */
  .get("/api/profiles", () => {
    const activeId = getActiveProfileId();
    const metas = listProfileMetas();
    return {
      activeId,
      profiles: metas.map((m) => ({
        ...m,
        active: m.id === activeId,
      })),
    };
  })
  .post("/api/profiles/switch", ({ body }) => {
    if (syncInFlight) {
      return new Response(JSON.stringify({ error: "当前档案正在同步数据中，请稍候同步完成后再切换跑友" }), { status: 409 });
    }
    const id = (body as any)?.id;
    if (!id) return new Response(JSON.stringify({ error: "缺少档案 ID" }), { status: 400 });
    stopFollow();
    setActiveProfileId(id);
    switchProfileDatabase(getProfileDbPath(id));
    return { ok: true, activeId: id };
  })
  .post("/api/profiles/create", ({ body }) => {
    if (syncInFlight) {
      return new Response(JSON.stringify({ error: "当前档案正在同步数据中，请稍候同步完成后再新建跑友" }), { status: 409 });
    }
    const name = (body as any)?.name;
    // 继承当前活跃档案的 AI 配置与运动类型设置
    let aiRow: any = null;
    let aiPresetRows: any[] = [];
    let syncRow: any = null;
    try {
      aiRow = sqlite.query("SELECT * FROM ai_settings WHERE id = 1 LIMIT 1").get();
      aiPresetRows = sqlite.query("SELECT * FROM ai_provider_presets").all() as any[];
      syncRow = sqlite.query("SELECT * FROM sync_settings WHERE id = 1 LIMIT 1").get();
    } catch {}

    stopFollow();
    const newProfile = createNewProfile(name);
    setActiveProfileId(newProfile.id);
    switchProfileDatabase(getProfileDbPath(newProfile.id));

    try {
      if (aiRow) {
        sqlite.query(`
          INSERT INTO ai_settings (id, provider, base_url, api_key, model, temperature, max_tokens, updated_at)
          VALUES (1, ?, ?, ?, ?, ?, ?, unixepoch())
          ON CONFLICT(id) DO UPDATE SET
            provider = excluded.provider,
            base_url = excluded.base_url,
            api_key = excluded.api_key,
            model = excluded.model,
            temperature = excluded.temperature,
            max_tokens = excluded.max_tokens,
            updated_at = unixepoch()
        `).run(aiRow.provider, aiRow.base_url, aiRow.api_key, aiRow.model, aiRow.temperature, aiRow.max_tokens);
      }
      if (aiPresetRows.length > 0) {
        sqlite.query(`
          CREATE TABLE IF NOT EXISTS ai_provider_presets (
            provider_id TEXT PRIMARY KEY,
            provider TEXT NOT NULL DEFAULT 'openai',
            base_url TEXT NOT NULL,
            api_key TEXT NOT NULL,
            model TEXT NOT NULL,
            temperature REAL NOT NULL DEFAULT 0.7,
            max_tokens INTEGER NOT NULL DEFAULT 64000,
            updated_at INTEGER NOT NULL DEFAULT (unixepoch())
          )
        `).run();
        const ins = sqlite.query(`
          INSERT INTO ai_provider_presets (provider_id, provider, base_url, api_key, model, temperature, max_tokens, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())
          ON CONFLICT(provider_id) DO UPDATE SET
            provider = excluded.provider,
            base_url = excluded.base_url,
            api_key = excluded.api_key,
            model = excluded.model,
            temperature = excluded.temperature,
            max_tokens = excluded.max_tokens,
            updated_at = unixepoch()
        `);
        for (const p of aiPresetRows) {
          ins.run(p.provider_id, p.provider, p.base_url, p.api_key, p.model, p.temperature, p.max_tokens);
        }
      }
      if (syncRow) {
        sqlite.query(`
          INSERT INTO sync_settings (id, sport_type_codes, updated_at)
          VALUES (1, ?, unixepoch())
          ON CONFLICT(id) DO UPDATE SET
            sport_type_codes = excluded.sport_type_codes,
            updated_at = unixepoch()
        `).run(syncRow.sport_type_codes);
      }
    } catch {}

    return { ok: true, profile: newProfile };
  })
  .put("/api/profiles/:id", ({ params, body }) => {
    const name = (body as any)?.name;
    const updated = updateProfileMeta(params.id, { name });
    return { ok: true, profile: updated };
  })
  .delete("/api/profiles/:id", ({ params }) => {
    if (syncInFlight) {
      return new Response(JSON.stringify({ error: "当前正在同步数据中，请稍候同步完成后再删除档案" }), { status: 409 });
    }
    try {
      stopFollow();
      deleteProfile(params.id);
      switchProfileDatabase(getProfileDbPath(getActiveProfileId()));
      return { ok: true, activeId: getActiveProfileId() };
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 400 });
    }
  })

  /** 系统数据管理：查看目录路径与彻底抹除所有本地数据 */
  .get("/api/system/data-info", () => ({ rootDataDir: ROOT_DATA_DIR }))
  .post("/api/system/wipe-data", () => {
    if (syncInFlight) {
      return new Response(JSON.stringify({ error: "当前正在同步数据中，请稍候同步完成后再清空数据" }), { status: 409 });
    }
    try {
      stopFollow();
      closeCurrentDatabase();
      wipeAllLocalData();
      switchProfileDatabase(getProfileDbPath(getActiveProfileId()));
      return { ok: true, activeId: getActiveProfileId() };
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500 });
    }
  })

  /** COROS 授权与账号连接 */
  .get("/api/auth/status", () => getAuthStatus())
  .post("/api/auth/start", async () => {
    try {
      return await startAuthFlow();
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500 });
    }
  })
  .post("/api/auth/disconnect", async () => await disconnectAuth())
  .post("/api/auth/cancel", async () => await cancelAuthFlow())
  .post("/api/auth/resolve-mismatch", ({ body }) => {
    try {
      const action = (body as any)?.action;
      if (!action || !["create_new", "overwrite", "merge"].includes(action)) {
        return new Response(JSON.stringify({ error: "无效的操作指令" }), { status: 400 });
      }
      const res = resolveAccountMismatch(action);
      return res;
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 400 });
    }
  })
  .post("/api/open-external", ({ body }) => {
    const url = (body as any)?.url;
    if (typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://")) && !/[\r\n\0"'`]/.test(url)) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          openExternalUrl(url);
          return { ok: true };
        }
      } catch {}
    }
    return new Response(JSON.stringify({ error: "Invalid URL" }), { status: 400 });
  })

  /** Garmin (佳明) 授权与同步 */
  .get("/api/garmin/auth/status", () => getGarminMultiAuthStatus())
  .post("/api/garmin/auth/connect", async ({ body }) => {
    try {
      const { apiKey, region } = (body || {}) as { apiKey?: string; region?: "auto" | "global" | "cn" };
      if (!apiKey) throw new Error("请输入 Garmin Personal API Key");
      return await connectGarmin(apiKey, region ?? "auto");
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 400 });
    }
  })
  .post("/api/garmin/auth/disconnect", ({ body }) => {
    const { region } = (body || {}) as { region?: "cn" | "global" | "all" };
    return disconnectGarmin(region);
  })
  .post("/api/garmin/sync", async ({ body }) => {
    try {
      const { limit, region } = (body || {}) as { limit?: number; region?: "cn" | "global" | "all" };
      return await syncGarminActivities({ limit: limit ?? 100, region: region ?? "all" });
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500 });
    }
  })
  .get("/api/garmin/sync/progress", () => getGarminSyncProgress())

  /** 可插拔多品牌数据源（卡槽式管理） */
  .get("/api/providers", async () => {
    const list = registry.getAll();
    const result = [];
    for (const p of list) {
      result.push({
        id: p.id,
        brand: p.brand,
        name: p.name,
        icon: p.icon,
        connected: await p.isConnected(),
        auth: await p.getAuthStatus(),
      });
    }
    return result;
  })
  .post("/api/providers/sync", async ({ body }) => {
    try {
      const { providerId, days, limit } = (body || {}) as { providerId?: string; days?: number; limit?: number };
      if (providerId) {
        return await registry.syncOne(providerId, { days, limit });
      }
      return await registry.syncAll({ days, limit });
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500 });
    }
  })

  .post("/api/sync", async ({ query }) => {
    const auth = getAuthStatus();
    if (!auth.connected) {
      return new Response(JSON.stringify({ error: "尚未连接 COROS 账号，请先完成授权" }), { status: 400 });
    }
    if (auth.mismatch) {
      return new Response(JSON.stringify({ error: "检测到高驰账号不一致，请先确认处理方式" }), { status: 409 });
    }
    if (syncInFlight) {
      return new Response(JSON.stringify({ error: activeSyncProgress.message || "同步正在进行中，请稍候" }), { status: 429 });
    }
    syncInFlight = true;
    const startedAt = Date.now();
    updateSyncProgress({
      active: true,
      phase: "records",
      current: 0,
      total: 100,
      percent: 2,
      message: "正在连接高驰服务...",
      startedAt,
      error: null,
    });
    const days = Number((query as any).days ?? 365);
    const withLaps = (query as any).laps !== "false";
    try {
      const res = await syncAll({
        days,
        withLaps,
        onProgress: (p) => updateSyncProgress({ active: true, ...p }),
      });
      updateSyncProgress({
        active: false,
        phase: "done",
        percent: 100,
        message: `同步完成：${res.activities} 次活动、${res.details} 条详情`,
      });
      try {
        const fresh = db
          .select({ labelId: activities.labelId })
          .from(activities)
          .orderBy(desc(activities.dateLabel), desc(activities.startTs))
          .limit(10)
          .all()
          .map((x) => x.labelId);
        await runWorkflow({ labelIds: fresh });
      } catch (wfErr) {
        console.error("workflow after /api/sync failed:", wfErr);
      }
      return res;
    } catch (e) {
      const errMsg = `同步失败：${(e as Error).message}`;
      updateSyncProgress({
        active: false,
        phase: "error",
        percent: 100,
        message: errMsg,
        error: errMsg,
      });
      throw e;
    } finally {
      syncInFlight = false;
    }
  })

  /** 获取当前同步实时进度与状态（供前端进度条轮询） */
  .get("/api/sync/progress", () => {
    return {
      ...activeSyncProgress,
      elapsedSec: activeSyncProgress.startedAt ? Math.round((Date.now() - activeSyncProgress.startedAt) / 1000) : 0,
    };
  })

  /**
   * 同步哪些运动类型 —— 由使用者在设置页勾选。
   *
   * GET 同时返回分组编码表（前端勾选列表的来源）和当前选中值，
   * 免得前后端各维护一份编码表然后慢慢对不上。
   */
  .get("/api/sync/sports", () => sportSettingsPayload())
  .put("/api/sync/sports", async ({ body }) => {
    try {
      const codes = saveSportTypeCodes((body as any)?.codes);
      return { ok: true, codes };
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 400 });
    }
  })

  /** FIT 下载额度（50/24h，海拔分析依赖它） */
  .get("/api/sync/quota", () => fitQuotaStatus())

  /** 后台跟随：手表上传后自动探测 */
  .get("/api/sync/follow", () => followState())
  .post("/api/sync/follow", () => {
    const auth = getAuthStatus();
    if (!auth.connected) {
      return new Response(JSON.stringify({ error: "尚未连接 COROS 账号，无法开启跟随" }), { status: 400 });
    }
    if (auth.mismatch) {
      return new Response(JSON.stringify({ error: "检测到高驰账号不一致，请先确认处理方式" }), { status: 409 });
    }
    return startFollow();
  })
  .delete("/api/sync/follow", () => stopFollow())

  /**
   * 快速同步 —— 给前端按钮用。
   *
   * 与 /api/sync 的区别：
   *  - 智能自适应增量窗口：如果是新跑友无记录，默认拉取 365 天（1年）；若已有数据，则自动按距今日期增量回溯
   *  - 加了并发锁与全局进度广播：连点两下会友好报告当前正在进行的进度，不会造成二次冲击
   *  - 返回结构化结果（含新增了多少条），前端可以明确告诉用户"同步到了"
   */
  .post("/api/sync/quick", async ({ query }) => {
    const auth = getAuthStatus();
    if (!auth.connected) {
      return { ok: false, message: "尚未连接 COROS 账号，请先完成授权" };
    }
    if (auth.mismatch) {
      return { ok: false, message: "检测到高驰账号不一致，请先在看板中确认处理方式" };
    }
    if (syncInFlight) {
      return { ok: false, busy: true, message: activeSyncProgress.message || "同步正在进行中，请稍候" };
    }
    syncInFlight = true;
    const startedAt = Date.now();
    updateSyncProgress({
      active: true,
      phase: "records",
      current: 0,
      total: 100,
      percent: 2,
      message: "正在连接高驰服务...",
      startedAt,
      error: null,
    });
    try {
      const before = db
        .select({ labelId: activities.labelId })
        .from(activities)
        .all().length;

      // 智能自适应同步窗口：
      // 1. 检查当前档案是否曾成功完成过至少一次 365 天的历史全量回溯（确保算法具备 1 年基线锚点）
      const hasFullSync = (sqlite.query(
        "SELECT 1 FROM sync_log WHERE status = 'ok' AND detail LIKE '%\"days\":365%' LIMIT 1"
      ).get() as { 1: number } | undefined) !== undefined;

      let syncDays = 3;
      const latest = one(db.select({ d: activities.dateLabel }).from(activities).orderBy(desc(activities.date)).limit(1).all())?.d;
      if (!latest || !hasFullSync) {
        // 无数据或尚未建立 1 年全量基线：自动拉取 365 天历史训练与比赛锚点
        syncDays = 365;
      } else {
        const lastDate = new Date(latest);
        if (!isNaN(lastDate.getTime())) {
          const diffDays = Math.ceil((Date.now() - lastDate.getTime()) / (1000 * 60 * 60 * 24));
          syncDays = Math.max(3, Math.min(365, diffDays + 1));
        }
      }
      const result = await syncAll({
        days: syncDays,
        withLaps: true,
        onProgress: (p) => {
          updateSyncProgress({
            active: true,
            ...p,
          });
        },
      });
      const after = db.select().from(activities).all().length;

      // 同步完成后自动跑一遍工作流：把新数据变成可用的结论
      // （海拔、预测、备赛简报、AI 分析…每步可独立开关）
      let workflow: Awaited<ReturnType<typeof runWorkflow>> | null = null;
      const autoRun = query.workflow !== "false" && !isRunning();
      if (autoRun) {
        updateSyncProgress({
          active: true,
          phase: "workflow",
          current: 96,
          total: 100,
          percent: 96,
          message: "正在计算疲劳指数与备赛预测模型...",
        });
        try {
          // 把本次新增的活动 id 传下去，让各 step 只处理增量；若无新增则默认取最近 10 次活动
          const newCount = after - before;
          const fresh = newCount > 0
            ? db
                .select({ labelId: activities.labelId })
                .from(activities)
                .orderBy(activities.dateLabel)
                .all()
                .slice(-newCount)
                .map((x) => x.labelId)
            : db
                .select({ labelId: activities.labelId })
                .from(activities)
                .orderBy(desc(activities.dateLabel), desc(activities.startTs))
                .limit(10)
                .all()
                .map((x) => x.labelId);
          workflow = await runWorkflow({ labelIds: fresh });
        } catch (e) {
          // 工作流失败不该让同步失败 —— 数据已经进来了
          workflow = null;
          console.error("workflow failed:", e);
        }
      }

      const finalMsg =
        after > before
          ? `同步完成，新增 ${after - before} 次训练` +
            (workflow ? `｜${workflow.summary}` : "")
          : workflow
            ? `无新数据｜${workflow.summary}`
            : "同步完成，没有新数据";

      updateSyncProgress({
        active: false,
        phase: "done",
        current: 100,
        total: 100,
        percent: 100,
        message: finalMsg,
      });

      return {
        ok: true,
        busy: false,
        newActivities: after - before,
        workflow,
        activities: result.activities,
        details: result.details,
        lapRows: result.lapRows,
        errors: result.errors,
        fitQuotaLeft: result.fitQuotaLeft,
        conflictsDetected: (result as any).conflictsDetected ?? 0,
        conflictsResolved: (result as any).conflictsResolved ?? 0,
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
        message: finalMsg,
      };
    } catch (e) {
      const errMsg = `同步失败：${e instanceof Error ? e.message : String(e)}`;
      updateSyncProgress({
        active: false,
        phase: "error",
        percent: 100,
        message: errMsg,
        error: errMsg,
      });
      return {
        ok: false,
        busy: false,
        message: errMsg,
      };
    } finally {
      syncInFlight = false;
    }
  })

  // ---------- 工作流 ----------
  /** 列出所有可插拔步骤及其当前开关状态 */
  .get("/api/workflow/steps", () => ({
    steps: describeSteps(),
    config: loadConfig(),
    running: isRunning(),
  }))

  /** 读取当前配置 */
  .get("/api/workflow/config", () => loadConfig())

  /** 保存配置（每步开关 + 参数） */
  .put("/api/workflow/config", async ({ body }) => {
    const b = (body ?? {}) as Partial<WorkflowConfig>;
    if (!b || typeof b !== "object" || !("steps" in b)) {
      return new Response(JSON.stringify({ error: "缺少 steps" }), { status: 400 });
    }
    return saveConfig(b as WorkflowConfig);
  })

  /** 手动跑一遍工作流（不触发同步） */
  .post("/api/workflow/run", async ({ body, query }) => {
    if (isRunning()) {
      return new Response(JSON.stringify({ error: "工作流正在运行中" }), { status: 409 });
    }
    const b = (body ?? {}) as any;
    const only: string[] | undefined = Array.isArray(b.only) ? b.only : undefined;
    let labelIds: string[] = Array.isArray(b.labelIds) ? b.labelIds : [];
    if (labelIds.length === 0) {
      labelIds = db
        .select({ labelId: activities.labelId })
        .from(activities)
        .orderBy(desc(activities.dateLabel), desc(activities.startTs))
        .limit(10)
        .all()
        .map((x) => x.labelId);
    }
    return await runWorkflow({ labelIds, only });
  })

  /** 上次运行结果（页面刷新后仍能看到） */
  .get("/api/workflow/last", () => loadLastRun())

  // ---------- 赛事管理 ----------
  .get("/api/races", () => listRaces())

  .post("/api/races", async ({ body }) => {
    try {
      const b = (body ?? {}) as any;
      if (!b.date || !b.name || !b.distanceKm) {
        return new Response(JSON.stringify({ error: "缺少 date / name / distanceKm" }), { status: 400 });
      }
      const row = createRace({
        date: b.date,
        name: b.name,
        city: b.city ?? null,
        distanceKm: Number(b.distanceKm),
        goalSec: b.goalSec ? Number(b.goalSec) : null,
        routeText: b.routeText ?? null,
        routeKind: b.routeKind ?? "auto",
        routeFileName: b.routeFileName ?? null,
        gpx: b.gpx ?? null,
        labelId: b.labelId ?? null,
        notes: b.notes ?? null,
      });
      return await buildRaceProfile(row);
    } catch (e) {
      return new Response(
        JSON.stringify({ error: e instanceof Error ? e.message : String(e) }),
        { status: 400 },
      );
    }
  })

  /**
   * 只改备注与训练关联，不碰路线。
   *
   * 为什么单独开一个端点：备注是**赛后**才写得出来的（累不累、哪里抽筋，
   * 要跑完才知道），而路线是赛前就定好的。跑完之后再提交一次完整表单，
   * 会有把 GPX 弄丢的风险 —— 所以把「主观体感」和「客观路线」拆开更新。
   */
  .put("/api/races/:id/notes", async ({ params, body }) => {
    const b = (body ?? {}) as any;
    const id = Number(params.id);
    const row = db.select().from(races).where(eq(races.id, id)).get();
    if (!row) return new Response(JSON.stringify({ error: "赛事不存在" }), { status: 404 });

    // labelId 传了就校验它真的存在，避免关联到脏 id 后永远查不出数据
    let labelId = b.labelId === undefined ? row.labelId : b.labelId || null;
    if (labelId) {
      const act = db
        .select({ labelId: activities.labelId })
        .from(activities)
        .where(eq(activities.labelId, labelId))
        .get();
      if (!act) {
        return new Response(
          JSON.stringify({ error: "找不到这次训练，请先同步数据，或检查是否选了同一天的其他记录" }),
          { status: 400 },
        );
      }
    }

    db.update(races)
      .set({
        notes: b.notes === undefined ? row.notes : b.notes || null,
        labelId,
        updatedAt: Math.floor(Date.now() / 1000),
      })
      .where(eq(races.id, id))
      .run();
    return db.select().from(races).where(eq(races.id, id)).get();
  })

  /**
   * 轨迹文件预检 —— 只解析，不入库。
   *
   * 为什么要有这个独立端点：让用户在填完整张表**之前**就知道这份文件能不能用。
   * 否则常见体验是"填了 8 个字段 → 点保存 → 报错 → 不知道是文件选错了还是别的"，
   * 而导错格式是这一步最高频的失败原因。
   *
   * 返回的距离/爬升来自同一套解析器，与真正入库时算出来的完全一致 ——
   * 预检说 42.31km，保存后就不会变成别的数。
   */
  .post("/api/races/parse-route", async ({ body }) => {
    const b = (body ?? {}) as any;
    const parsed = parseRouteFile(String(b.text ?? ""), b.routeKind ?? "auto");
    if (parsed.error || !parsed.track) {
      return {
        ok: false,
        kind: parsed.kind,
        error: parsed.error ?? "轨迹文件解析失败",
      };
    }
    const track = parsed.track;
    return {
      ok: true,
      kind: parsed.kind,
      hasElevation: parsed.hasElevation,
      pointCount: track.points.length,
      /** 剖面图实际会画的点数 —— 展示层裁剪，与入库的完整点序列不是一回事 */
      profilePointCount: pickForDisplay(track.points).length,
      sampleSpacingM: track.sampleSpacingM,
      coarseSpacing: track.sampleSpacingM > COARSE_SPACING_M,
      distanceKm: Number((track.distanceM / 1000).toFixed(2)),
      gainM: track.gainM,
      lossM: track.lossM,
      eleMin: track.eleMin,
      eleMax: track.eleMax,
      sourceNote: routeSourceNote(parsed.kind, b.fileName ?? null),
    };
  })

  /** 上传 GPX 更新路线（赛事名/日期可同时改） */
  .post("/api/races/:id/route", async ({ params, body }) => {
    try {
      const b = (body ?? {}) as any;
      const row = updateRace(Number(params.id), {
        routeText: b.routeText ?? null,
        routeKind: b.routeKind ?? "auto",
        routeFileName: b.routeFileName ?? null,
        gpx: b.gpx ?? null,
        clearRoute: b.clearRoute === true,
        name: b.name,
        date: b.date,
        goalSec: b.goalSec !== undefined ? (b.goalSec ? Number(b.goalSec) : null) : undefined,
        city: b.city,
      });
      if (!row) return new Response(JSON.stringify({ error: "赛事不存在" }), { status: 404 });
      return await buildRaceProfile(row);
    } catch (e) {
      return new Response(
        JSON.stringify({ error: e instanceof Error ? e.message : String(e) }),
        { status: 400 },
      );
    }
  })

  .get("/api/races/:id", async ({ params }) => {
    const row = getRace(Number(params.id));
    if (!row) return new Response(JSON.stringify({ error: "赛事不存在" }), { status: 404 });
    return await buildRaceProfile(row);
  })

  /**
   * 完整备赛简报 = 路线画像（静态）+ 备赛方案（动态）。
   *
   * 分成两个端点是刻意的：路线一年不变，算完就该缓存；
   * 而备赛方案每多跑一节课都要重算。前端分开取，避免每次同步都重查 DEM。
   */
  .get("/api/races/:id/briefing", async ({ params }) => {
    const row = getRace(Number(params.id));
    if (!row) return new Response(JSON.stringify({ error: "赛事不存在" }), { status: 404 });
    const profile = await buildRaceProfile(row);
    return { ...profile, briefing: buildBriefing(profile, row.goalSec, row.date) };
  })

  .delete("/api/races/:id", ({ params }) => ({ ok: deleteRace(Number(params.id)) }))

  /**
   * 人工指定某场比赛是否计入能力基准。
   *
   * 自动判定只看数据形态（后程配速与心率同步下滑），不推断原因，
   * 而原因只有本人才知道；规则也不一定适用于每个人。所以这里给一个覆盖入口：
   *   excluded=true  → 强制排除（可带原因）
   *   excluded=false → 强制纳入，覆盖自动判定
   *   excluded=null  → 撤销人工设定，交回自动判定
   *
   * 写在 activities 的额外两列上，而同步的 upsert 不写它们，所以不会被同步冲掉。
   */
  .post("/api/races/anchors/:labelId/exclude", async ({ params, body }) => {
    const b = (body ?? {}) as any;
    const labelId = decodeURIComponent(params.labelId);
    if (typeof b.excluded !== "boolean" && b.excluded !== null) {
      return new Response(JSON.stringify({ error: "excluded 必须是 true / false / null" }), { status: 400 });
    }
    const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 200) : null;
    try {
      setAnchorExclusion(labelId, b.excluded, reason);
      return { ok: true, labelId, excluded: b.excluded, reason };
    } catch (e) {
      return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status: 400 });
    }
  });

function ensureCoachTables() {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS ai_coach_profiles (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
      target_type text DEFAULT 'fitness' NOT NULL,
      race_id integer,
      target_race_date text,
      target_distance text DEFAULT 'general' NOT NULL,
      target_time_sec integer,
      days_per_week integer DEFAULT 4 NOT NULL,
      preferred_days_json text DEFAULT '[2,4,6,0]' NOT NULL,
      long_run_day integer DEFAULT 0 NOT NULL,
      methodology text DEFAULT 'hybrid' NOT NULL,
      intensity_target text DEFAULT 'balanced' NOT NULL,
      include_strength integer DEFAULT 1 NOT NULL,
      climate_type text DEFAULT 'auto' NOT NULL,
      has_treadmill integer DEFAULT 1 NOT NULL,
      travel_mode_json text,
      created_at integer DEFAULT (unixepoch()) NOT NULL,
      updated_at integer DEFAULT (unixepoch()) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_coach_plans (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
      profile_id integer NOT NULL,
      title text NOT NULL,
      start_date text NOT NULL,
      end_date text NOT NULL,
      total_weeks integer NOT NULL,
      current_week integer DEFAULT 1 NOT NULL,
      status text DEFAULT 'active' NOT NULL,
      baseline_snapshot_json text NOT NULL,
      macro_outline_json text NOT NULL,
      created_at integer DEFAULT (unixepoch()) NOT NULL,
      updated_at integer DEFAULT (unixepoch()) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_coach_workouts (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
      plan_id integer NOT NULL,
      date text NOT NULL,
      week_index integer NOT NULL,
      day_of_week integer NOT NULL,
      phase text DEFAULT 'base' NOT NULL,
      workout_type text NOT NULL,
      title text NOT NULL,
      description text NOT NULL,
      distance_km real DEFAULT 0 NOT NULL,
      duration_minutes integer DEFAULT 0 NOT NULL,
      target_pace_min_sec integer,
      target_pace_max_sec integer,
      target_hr_min integer,
      target_hr_max integer,
      structure_json text,
      alternative_json text,
      actual_label_id text,
      actual_distance_km real,
      actual_avg_pace_sec real,
      actual_avg_hr integer,
      compliance_score integer,
      status text DEFAULT 'pending' NOT NULL,
      created_at integer DEFAULT (unixepoch()) NOT NULL,
      updated_at integer DEFAULT (unixepoch()) NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_coach_reviews (
      id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
      plan_id integer NOT NULL,
      week_index integer NOT NULL,
      start_date text NOT NULL,
      end_date text NOT NULL,
      planned_volume_km real NOT NULL,
      actual_volume_km real NOT NULL,
      completion_rate_pct integer NOT NULL,
      acwr real,
      cardiac_decoupling_status text DEFAULT 'insufficient_data' NOT NULL,
      fatigue_assessment text DEFAULT 'optimal' NOT NULL,
      adjustment_decision text DEFAULT 'advance' NOT NULL,
      review_markdown text NOT NULL,
      created_at integer DEFAULT (unixepoch()) NOT NULL
    );
  `);
}

app

  // ---------- AI 科学教练与自适应课表 ----------
  .get("/api/coach/profile", () => {
    try {
      ensureCoachTables();
      let profile = db.select().from(aiCoachProfiles).where(eq(aiCoachProfiles.id, 1)).get();
      if (!profile) {
        profile = db
          .insert(aiCoachProfiles)
          .values({
            id: 1,
            targetType: "fitness",
            targetDistance: "general",
            daysPerWeek: 4,
            preferredDaysJson: JSON.stringify([2, 4, 6, 0]),
            longRunDay: 0,
            methodology: "hybrid",
            intensityTarget: "balanced",
            includeStrength: 1,
            climateType: "auto",
            hasTreadmill: 1,
          })
          .returning()
          .get();
      }
      return profile;
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })
  .post("/api/coach/profile", async ({ body }) => {
    try {
      ensureCoachTables();
      const b = (body ?? {}) as any;
      const existing = db.select().from(aiCoachProfiles).where(eq(aiCoachProfiles.id, 1)).get();

      const isRaceTarget = b.targetType === "race";
      const dataToSave = {
        targetType: isRaceTarget ? "race" : "fitness",
        raceId: isRaceTarget && b.raceId ? Number(b.raceId) : null,
        targetRaceDate: isRaceTarget && b.targetRaceDate ? b.targetRaceDate : null,
        targetDistance: b.targetDistance || (isRaceTarget ? "marathon" : "general"),
        targetTimeSec: b.targetTimeSec ? Number(b.targetTimeSec) : null,
        daysPerWeek: Math.max(3, Math.min(6, Number(b.daysPerWeek || 4))),
        preferredDaysJson: typeof b.preferredDaysJson === "string" ? b.preferredDaysJson : JSON.stringify(b.preferredDays || [2, 4, 6, 0]),
        longRunDay: b.longRunDay != null ? Number(b.longRunDay) : 0,
        methodology: b.methodology || "hybrid",
        intensityTarget: b.intensityTarget || "balanced",
        includeStrength: b.includeStrength !== undefined && b.includeStrength !== null ? (b.includeStrength ? 1 : 0) : 1,
        climateType: b.climateType || "auto",
        hasTreadmill: b.hasTreadmill ? 1 : 0,
        travelModeJson: b.travelModeJson ? (typeof b.travelModeJson === "string" ? b.travelModeJson : JSON.stringify(b.travelModeJson)) : null,
        updatedAt: Math.floor(Date.now() / 1000),
      };

      if (existing) {
        db.update(aiCoachProfiles).set(dataToSave).where(eq(aiCoachProfiles.id, 1)).run();
      } else {
        db.insert(aiCoachProfiles).values({ id: 1, ...dataToSave }).run();
      }
      return { ok: true, profile: db.select().from(aiCoachProfiles).where(eq(aiCoachProfiles.id, 1)).get() };
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })
  .get("/api/coach/baseline", () => {
    try {
      ensureCoachTables();
      return computeAthleteBaseline();
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })
  .get("/api/coach/plan", () => {
    try {
      ensureCoachTables();
      const profile = db.select().from(aiCoachProfiles).where(eq(aiCoachProfiles.id, 1)).get();
      if (!profile) return { plan: null, workouts: [], reviews: [] };

      const plan = db
        .select()
        .from(aiCoachPlans)
        .where(and(eq(aiCoachPlans.profileId, profile.id), eq(aiCoachPlans.status, "active")))
        .orderBy(desc(aiCoachPlans.id))
        .get();

      if (!plan) return { plan: null, workouts: [], reviews: [] };

      const rawWorkouts = db
        .select()
        .from(aiCoachWorkouts)
        .where(eq(aiCoachWorkouts.planId, plan.id))
        .orderBy(asc(aiCoachWorkouts.date), desc(aiCoachWorkouts.id))
        .all();

      // 去重同日期的课表，并自动清理数据库历史遗留的重复脏数据
      const workoutsMap = new Map<string, typeof rawWorkouts[number]>();
      const duplicateIdsToDelete: number[] = [];

      for (const w of rawWorkouts) {
        const prev = workoutsMap.get(w.date);
        if (!prev) {
          workoutsMap.set(w.date, w);
        } else {
          const prevScore = (prev.status === "completed" || Boolean(prev.actualLabelId)) ? 100 : (prev.status === "missed" ? 50 : 10);
          const currScore = (w.status === "completed" || Boolean(w.actualLabelId)) ? 100 : (w.status === "missed" ? 50 : 10);
          if (currScore > prevScore) {
            duplicateIdsToDelete.push(prev.id);
            workoutsMap.set(w.date, w);
          } else {
            duplicateIdsToDelete.push(w.id);
          }
        }
      }

      if (duplicateIdsToDelete.length > 0) {
        for (const dupId of duplicateIdsToDelete) {
          try {
            db.delete(aiCoachWorkouts).where(eq(aiCoachWorkouts.id, dupId)).run();
          } catch {}
        }
      }

      const workouts = Array.from(workoutsMap.values()).sort((a, b) => a.date.localeCompare(b.date));
      syncWorkoutsWithActivities(workouts);

      const reviews = db
        .select()
        .from(aiCoachReviews)
        .where(eq(aiCoachReviews.planId, plan.id))
        .orderBy(desc(aiCoachReviews.weekIndex))
        .all();

      return { plan, workouts, reviews };
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })
  .post("/api/coach/plan/generate", async ({ body }) => {
    try {
      ensureCoachTables();
      const b = (body ?? {}) as any;
      let profile = db.select().from(aiCoachProfiles).where(eq(aiCoachProfiles.id, 1)).get();
      if (!profile) {
        profile = db.insert(aiCoachProfiles).values({ id: 1 }).returning().get();
      }
      const res = await generateTwoWeekRollingPlan(profile.id, b.startDate);
      return { ok: true, ...res };
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })
  .post("/api/coach/plan/review", async ({ body }) => {
    try {
      ensureCoachTables();
      const b = (body ?? {}) as any;
      const planId = Number(b.planId);
      const weekIndex = Number(b.weekIndex);
      if (!planId || !weekIndex) {
        return new Response(JSON.stringify({ error: "缺少 planId 或 weekIndex" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const result = await executeWeeklyReview(planId, weekIndex);
      return { ok: true, ...result };
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })
  .post("/api/coach/travel", async ({ body }) => {
    try {
      ensureCoachTables();
      const b = (body ?? {}) as any;
      const city = b.city ? String(b.city).trim() : null;
      const untilDate = b.untilDate ? String(b.untilDate).trim() : null;
      const travelJson = city && untilDate ? JSON.stringify({ city, untilDate }) : null;

      db.update(aiCoachProfiles)
        .set({ travelModeJson: travelJson, updatedAt: Math.floor(Date.now() / 1000) })
        .where(eq(aiCoachProfiles.id, 1))
        .run();

      return { ok: true, travelMode: travelJson ? JSON.parse(travelJson) : null };
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })
  .post("/api/coach/plan/end", async ({ body }) => {
    try {
      ensureCoachTables();
      const b = (body ?? {}) as any;
      const profile = db.select().from(aiCoachProfiles).where(eq(aiCoachProfiles.id, 1)).get();
      if (!profile) return { ok: true, message: "无活跃计划" };

      const planId = b.planId ? Number(b.planId) : null;
      if (planId) {
        db.update(aiCoachPlans)
          .set({ status: "archived", updatedAt: Math.floor(Date.now() / 1000) })
          .where(and(eq(aiCoachPlans.id, planId), eq(aiCoachPlans.profileId, profile.id)))
          .run();
      } else {
        db.update(aiCoachPlans)
          .set({ status: "archived", updatedAt: Math.floor(Date.now() / 1000) })
          .where(and(eq(aiCoachPlans.profileId, profile.id), eq(aiCoachPlans.status, "active")))
          .run();
      }
      return { ok: true, message: "训练计划已归档结束" };
    } catch (e: any) {
      return new Response(JSON.stringify({ error: e.message || String(e) }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  })

  // ---------- 活动 ----------
  .get("/api/activities", ({ query }) => {
    const q = query as Record<string, string>;
    const limit = Math.min(Number(q.limit ?? 60), 500);
    const conds = [];
    if (q.from) conds.push(gte(activities.dateLabel, q.from));
    if (q.to) conds.push(lte(activities.dateLabel, q.to));
    if (q.sport) conds.push(eq(activities.sportType, Number(q.sport)));

    const rows = db
      .select()
      .from(activities)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(activities.dateLabel), desc(activities.startTs))
      .limit(limit)
      .all();

    const details = db.select().from(activityDetails).all();
    const detailById = new Map(details.map((d) => [d.labelId, d]));

    return rows.map((a) => {
      const d = detailById.get(a.labelId);
      const unifiedLoad = d?.trainingLoad != null
        ? d.trainingLoad
        : computeUnifiedTrimp(a.durationSec ?? 0, a.avgHr);
      const heatImpact = !isIndoorSportType(a.sportType)
        ? evaluateHeatImpact(a.tempC, a.humidityPct, a.dewPointC, a.avgPaceSec)
        : null;
      return {
        ...a,
        heatImpact,
        detail: d ? {
          avgCadence: d.avgCadence, avgPower: d.avgPower, trainingLoad: unifiedLoad,
          trainingFocus: d.trainingFocus, performance: d.performance, aerobicTe: d.aerobicTe,
          bestKmSec: d.bestKmSec, elevGain: d.elevGain, elevLoss: d.elevLoss,
        } : {
          avgCadence: null, avgPower: null, trainingLoad: unifiedLoad,
          trainingFocus: null, performance: null, aerobicTe: null,
          bestKmSec: null, elevGain: null, elevLoss: null,
        },
      };
    });
  })

  .get("/api/activities/:labelId", ({ params }) => {
    const activity = one(db.select().from(activities).where(eq(activities.labelId, params.labelId)).all());
    if (!activity) return { error: "not found" };

    const detail = one(db.select().from(activityDetails).where(eq(activityDetails.labelId, params.labelId)).all());
    if (detail && detail.trainingLoad == null) {
      detail.trainingLoad = computeUnifiedTrimp(activity.durationSec ?? 0, activity.avgHr);
    }
    const lapRows = db
      .select()
      .from(laps)
      .where(eq(laps.labelId, params.labelId))
      .orderBy(asc(laps.lapIndex))
      .all();
    const reports = db
      .select()
      .from(aiReports)
      .where(eq(aiReports.labelId, params.labelId))
      .orderBy(desc(aiReports.createdAt))
      .all();

    let comparisonActivity: any = null;
    if (activity.duplicateOf) {
      const compAct = one(db.select().from(activities).where(eq(activities.labelId, activity.duplicateOf)).all());
      if (compAct) {
        const compDetail = one(db.select().from(activityDetails).where(eq(activityDetails.labelId, activity.duplicateOf)).all());
        const compLaps = db.select().from(laps).where(eq(laps.labelId, activity.duplicateOf)).orderBy(asc(laps.lapIndex)).all();
        comparisonActivity = {
          activity: compAct,
          detail: compDetail,
          laps: compLaps,
        };
      }
    }

    const totalLapDist = lapRows.reduce((s, l) => s + l.distanceM, 0);
    const first = lapRows[0];
    const profile = one(db.select().from(users).all());
    const age = ageFromBirthday(profile?.birthday ?? null);
    const session = buildSessions().find((s) => s.labelIds.includes(params.labelId));

    const heatImpact = !isIndoorSportType(activity.sportType)
      ? evaluateHeatImpact(activity.tempC, activity.humidityPct, activity.dewPointC, activity.avgPaceSec)
      : null;

    return {
      activity,
      detail,
      heatImpact,
      comparisonActivity,
      sessionKey: session?.key ?? null,
      laps: lapRows,
      scatter: paceHrScatter(params.labelId),
      reports,
      zones: hrZones(lapRows, hrZoneOptions(age)),
      age,
      lapSummary: {
        count: lapRows.length,
        totalDistanceM: Math.round(totalLapDist),
        granularityM: first ? Math.round(first.distanceM) : null,
        distanceMatches: activity.distanceKm != null
          ? Math.abs(totalLapDist / 1000 - activity.distanceKm) < 0.05
          : null,
        fastestLapSec: lapRows.length > 1 ? Math.min(...lapRows.slice(0, -1).map((l) => l.avgPaceSec ?? Infinity)) : null,
        slowestLapSec: lapRows.length > 1 ? Math.max(...lapRows.slice(0, -1).map((l) => l.avgPaceSec ?? 0)) : null,
      },
    };
  })

  // ---------- 跑步环境温湿度历史回填 ----------
  .post("/api/weather/backfill", async ({ body }) => {
    const b = (body ?? {}) as { limit?: number; labelIds?: string[] };
    const limit = typeof b.limit === "number" && b.limit > 0 ? Math.min(b.limit, 1000) : 400;
    const res = await backfillMissingWeather({
      limit,
      labelIds: Array.isArray(b.labelIds) ? b.labelIds : undefined,
    });
    return { ok: true, ...res };
  })

  .get("/api/weather/climate", () => ({
    climate3d: summarizeClimateWindow(3),
    climate7d: summarizeClimateWindow(7),
    climate30d: summarizeClimateWindow(30),
  }))

  // ---------- 跨品牌活动冲突与智能去重 ----------
  .get("/api/conflicts", () => {
    return getActivityConflicts();
  })

  .post("/api/conflicts/detect", ({ body }) => {
    const b = (body ?? {}) as { primaryBrand?: "coros" | "garmin" };
    const res = detectActivityConflicts(b);
    return {
      ...res,
      conflicts: getActivityConflicts(),
    };
  })

  .post("/api/conflicts/resolve", ({ body }) => {
    const b = body as { primaryLabelId: string; secondaryLabelId: string; action: "set_primary" | "keep_both" };
    if (!b?.primaryLabelId || !b?.secondaryLabelId || !b?.action) {
      return { ok: false, error: "Missing required parameters" };
    }
    const success = resolveActivityConflict(b.primaryLabelId, b.secondaryLabelId, b.action);
    return { ok: success };
  })

  // ---------- 模拟测试数据管理 ----------
  .get("/api/test-data", () => {
    return getMockTestDataInfo();
  })

  .post("/api/test-data/clean", () => {
    return cleanMockTestData();
  })

  // ---------- 训练量 ----------
  .get("/api/volume/weekly", ({ query }) => weeklyVolume(Number((query as any).weeks ?? 16)))
  .get("/api/volume/monthly", ({ query }) => monthlyVolume(Number((query as any).months ?? 12)))

  // ---------- 训练负荷 ----------
  .get("/api/load", ({ query }) => loadSeries(Number((query as any).days ?? 90)))

  // ---------- 健康 / 恢复 ----------
  .get("/api/health", ({ query }) => {
    const days = Number((query as any).days ?? 60);
    const tail = <T,>(rows: T[]) => rows.slice(-days);
    const healthRows = tail(db.select().from(dailyHealth).orderBy(asc(dailyHealth.date)).all());
    let stressRows = tail(db.select().from(stress).orderBy(asc(stress.date)).all());
    // 容错兜底：若独立的 stress 序列偶发拉取为空，从 dailyHealth 中提取 stressAvg 补齐，保证图表正常展现
    if (stressRows.length === 0 && healthRows.length > 0) {
      stressRows = healthRows
        .filter((h) => h.stressAvg !== null && h.stressAvg !== undefined)
        .map((h) => ({ date: h.dateLabel, avgStress: h.stressAvg, level: null }));
    }

    const garminHealthRows = getGarminHealthList(days);
    const latestGarmin = garminHealthRows.length > 0 ? garminHealthRows[garminHealthRows.length - 1] : null;

    return {
      health: healthRows,
      hr: tail(db.select().from(heartRate).orderBy(asc(heartRate.date)).all()),
      stress: stressRows,
      sleep: tail(db.select().from(sleep).orderBy(asc(sleep.date)).all()),
      garmin: {
        records: garminHealthRows,
        latest: latestGarmin,
      },
      climate3d: summarizeClimateWindow(3),
    };
  })
  .post("/api/garmin/sync-health", async () => {
    return await syncGarminHealth(14);
  })

  .get("/api/fitness", () => ({
    latest: one(db.select().from(fitness).orderBy(desc(fitness.capturedAt)).limit(1).all()),
    history: db.select().from(fitness).orderBy(asc(fitness.capturedAt)).all(),
    climate30d: summarizeClimateWindow(30),
  }))

  .get("/api/recovery", () => ({
    latest: one(db.select().from(recovery).orderBy(desc(recovery.capturedAt)).limit(1).all()),
    climate3d: summarizeClimateWindow(3),
  }))

  .get("/api/profile", () => {
    const row = one(db.select().from(users).all());
    if (!row) return null;
    const age = ageFromBirthday(row.birthday ?? null);
    const z = hrZones([], hrZoneOptions(age));
    return {
      ...row,
      age,
      effectiveZones: z?.zones ?? [],
      observedMaxHr: z?.maxHr ?? null,
      hrMethod: z?.method ?? "五区间心率法",
    };
  })

  /**
   * 写入跑者个人档案与心率配置。
   *
   * 包含：
   *  - 身体基本指标：birthday（生日）、gender（性别）、heightCm（身高）、weightKg（体重）
   *  - 心率模式：auto（按 HRR 百分比推导）| custom（自定义五区间绝对数值）
   */
  .put("/api/profile", async ({ body }) => saveProfileHandler(body))
  .put("/api/profile/hr", async ({ body }) => saveProfileHandler(body))


  // ---------- 训练次（session）：同一天的多次记录合并 ----------
  .get("/api/sessions", ({ query }) => {
    const q = query as Record<string, string>;
    const gapSec = q.gapHours ? Number(q.gapHours) * 3600 : undefined;
    return buildSessions({ from: q.from, to: q.to, gapSec });
  })

  .get("/api/sessions/:key", ({ params, set }) => {
    const rawKey = params.key;
    const decodedKey = decodeURIComponent(rawKey);
    const normalizedKey = decodedKey.replace("#", "_");
    const labelIdInKey = decodedKey.includes("_")
      ? decodedKey.slice(decodedKey.indexOf("_") + 1)
      : decodedKey.includes("#")
      ? decodedKey.slice(decodedKey.indexOf("#") + 1)
      : decodedKey;

    const allSessions = buildSessions();
    const session = allSessions.find(
      (s) =>
        s.key === rawKey ||
        s.key === decodedKey ||
        s.key === normalizedKey ||
        s.key.replace("#", "_") === normalizedKey ||
        s.labelIds.includes(rawKey) ||
        s.labelIds.includes(decodedKey) ||
        s.labelIds.includes(labelIdInKey) ||
        s.comparisonActivities?.some(
          (c: any) =>
            c.labelId === rawKey ||
            c.labelId === decodedKey ||
            c.labelId === labelIdInKey ||
            decodedKey.endsWith(c.labelId)
        )
    );
    if (!session) {
      set.status = 404;
      return { error: `找不到训练场次: ${decodedKey}` };
    }

    const compIds = session.comparisonActivities?.map((c) => c.labelId) ?? [];
    const allLabelIds = Array.from(new Set([...session.labelIds, ...compIds]));

    const acts = db
      .select()
      .from(activities)
      .where(inArray(activities.labelId, allLabelIds))
      .orderBy(asc(activities.startTs))
      .all();
    const detailRows = db.select().from(activityDetails).where(inArray(activityDetails.labelId, allLabelIds)).all();
    const detailById = new Map(detailRows.map((d) => [d.labelId, d]));
    const profile = one(db.select().from(users).all());
    const age = ageFromBirthday(profile?.birthday ?? null);

    const reports = db
      .select()
      .from(aiSessionReports)
      .where(eq(aiSessionReports.sessionKey, session.key))
      .orderBy(desc(aiSessionReports.createdAt))
      .all();

    // 分圈只合并有效主力记录，避免双表记录重复拉长曲线
    const primaryLabelIds = acts.filter((a) => !a.isDuplicate).map((a) => a.labelId);
    const effectiveLabelIds = primaryLabelIds.length > 0 ? primaryLabelIds : session.labelIds;
    const laps = sessionLaps(effectiveLabelIds);
    const peak = Math.max(...laps.map((l) => l.maxHr || l.avgHr || 0), 0);

    // 智能识别双表对比记录：提取副表分圈与两表关键指标 Delta 差值
    const duplicateAct = acts.find((a) => a.isDuplicate === 1);
    const primaryAct = acts.find((a) => a.isDuplicate !== 1) || acts[0];
    const pairedAct = acts.find((a) => a.duplicateOf);
    const otherAct = pairedAct ? acts.find((a) => a.labelId === pairedAct.duplicateOf) : null;
    const actA = primaryAct ?? pairedAct;
    const actB = duplicateAct ?? otherAct ?? acts.find((a) => a.labelId !== actA?.labelId);

    let comparisonLaps: ReturnType<typeof sessionLaps> = [];
    let comparisonStats: any = null;

    if (actA && actB && actA.labelId !== actB.labelId) {
      comparisonLaps = sessionLaps([actB.labelId]);

      const detailA = detailById.get(actA.labelId);
      const detailB = detailById.get(actB.labelId);
      const loadA = detailA?.trainingLoad != null ? detailA.trainingLoad : computeUnifiedTrimp(actA.durationSec ?? 0, actA.avgHr);
      const loadB = detailB?.trainingLoad != null ? detailB.trainingLoad : computeUnifiedTrimp(actB.durationSec ?? 0, actB.avgHr);

      const distA = actA.distanceKm ?? 0;
      const distB = actB.distanceKm ?? 0;
      const distDiff = +(distB - distA).toFixed(3);
      const distDiffPct = distA > 0 ? +((distDiff / distA) * 100).toFixed(2) : 0;

      const durA = actA.durationSec ?? 0;
      const durB = actB.durationSec ?? 0;

      const paceA = actA.avgPaceSec ?? null;
      const paceB = actB.avgPaceSec ?? null;
      const paceDiff = paceA != null && paceB != null ? paceB - paceA : null;

      const hrA = actA.avgHr ?? null;
      const hrB = actB.avgHr ?? null;
      const hrDiff = hrA != null && hrB != null ? hrB - hrA : null;

      const maxHrA = Math.max(...laps.map((l) => l.maxHr ?? l.avgHr ?? 0).filter(Boolean), actA.avgHr ?? 0) || null;
      const maxHrB = Math.max(...comparisonLaps.map((l) => l.maxHr ?? l.avgHr ?? 0).filter(Boolean), actB.avgHr ?? 0) || null;
      const maxHrDiff = maxHrA != null && maxHrB != null ? maxHrB - maxHrA : null;

      const cadA = detailA?.avgCadence ?? null;
      const cadB = detailB?.avgCadence ?? null;
      const cadDiff = cadA != null && cadB != null ? cadB - cadA : null;

      const strideA = detailA?.avgStrideM ?? null;
      const strideB = detailB?.avgStrideM ?? null;
      const strideDiff = strideA != null && strideB != null ? +(strideB - strideA).toFixed(2) : null;

      const elevA = detailA?.elevGain ?? null;
      const elevB = detailB?.elevGain ?? null;
      const elevDiff = elevA != null && elevB != null ? elevB - elevA : null;

      comparisonStats = {
        primary: {
          labelId: actA.labelId,
          source: actA.source || "coros",
          name: actA.sportName,
          distanceKm: distA,
          durationSec: durA,
          avgPaceSec: paceA,
          avgHr: hrA,
          maxHr: maxHrA,
          avgCadence: cadA,
          avgStrideM: strideA,
          elevGain: elevA,
          trainingLoad: loadA,
        },
        secondary: {
          labelId: actB.labelId,
          source: actB.source || "garmin",
          name: actB.sportName,
          distanceKm: distB,
          durationSec: durB,
          avgPaceSec: paceB,
          avgHr: hrB,
          maxHr: maxHrB,
          avgCadence: cadB,
          avgStrideM: strideB,
          elevGain: elevB,
          trainingLoad: loadB,
        },
        delta: {
          distanceDiffKm: distDiff,
          distanceDiffPct: distDiffPct,
          durationDiffSec: durB - durA,
          paceDiffSec: paceDiff,
          avgHrDiff: hrDiff,
          maxHrDiff: maxHrDiff,
          avgCadenceDiff: cadDiff,
          avgStrideDiffM: strideDiff,
          elevGainDiff: elevDiff,
          trainingLoadDiff: loadA != null && loadB != null ? loadB - loadA : null,
        },
      };
    }

    return {
      session,
      activities: acts.map((a) => {
        const d = detailById.get(a.labelId);
        const unifiedLoad = d?.trainingLoad != null
          ? d.trainingLoad
          : computeUnifiedTrimp(a.durationSec ?? 0, a.avgHr);
        const heatImpact = !isIndoorSportType(a.sportType)
          ? evaluateHeatImpact(a.tempC, a.humidityPct, a.dewPointC, a.avgPaceSec)
          : null;
        return {
          ...a,
          heatImpact,
          detail: d ? { ...d, trainingLoad: unifiedLoad } : { trainingLoad: unifiedLoad },
        };
      }),
      laps,
      comparisonLaps,
      comparisonStats,
      zones: hrZones(laps, hrZoneOptions(age)),
      reports,
      age,
    };
  })

  // ---------- 训练次级 AI ----------
  .post("/api/ai/analyze-session", async ({ body }) => {
    try {
      const b = body as any;
      if (!b?.sessionKey) return new Response(JSON.stringify({ error: "缺少 sessionKey" }), { status: 400 });
      return await analyzeSession(String(b.sessionKey), b.focus ?? null);
    } catch (e) {
      return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status: 400 });
    }
  })

  .get("/api/ai/session-reports/:key", ({ params }) =>
    db
      .select()
      .from(aiSessionReports)
      .where(eq(aiSessionReports.sessionKey, params.key))
      .orderBy(desc(aiSessionReports.createdAt))
      .all())

  .get("/api/ai/session-report-index", () => {
    const rows = db
      .select({ sessionKey: aiSessionReports.sessionKey, n: aiSessionReports.id })
      .from(aiSessionReports)
      .all();
    return rows.reduce((m: Record<string, number>, r) => { m[r.sessionKey] = (m[r.sessionKey] ?? 0) + 1; return m; }, {});
  })

  // ---------- 周级 AI ----------
  //
  // weekStart 必须先归一化到周一：前端周跑量柱状图的键来自 weeklyVolume → isoWeek，
  // 永远是周一；但请求参数如果直接传进来而不校验，拼出来的 7 天区间会跨到相邻两周，
  // 结果就是「本周 53.3km vs 上周 53.3km」这种自己跟自己比的假对比。
  .post("/api/ai/analyze-week", async ({ body }) => {
    try {
      const b = body as any;
      if (!b?.weekStart) return new Response(JSON.stringify({ error: "缺少 weekStart" }), { status: 400 });
      const ws = normalizeWeekStart(String(b.weekStart));
      if (!ws) return new Response(JSON.stringify({ error: "weekStart 格式应为 yyyy-mm-dd" }), { status: 400 });
      return await analyzeWeek({ weekStart: ws, focus: b.focus ?? null });
    } catch (e) {
      return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status: 400 });
    }
  })

  .get("/api/ai/week-reports", ({ query }) => {
    const ws = (query as Record<string, string>)?.weekStart;
    const normalized = ws ? normalizeWeekStart(ws) : null;
    if (!normalized) return new Response(JSON.stringify({ error: "缺少或非法的 weekStart" }), { status: 400 });
    return db
      .select()
      .from(aiWeekReports)
      .where(eq(aiWeekReports.weekStart, normalized))
      .orderBy(desc(aiWeekReports.createdAt))
      .all();
  })

  /** 哪些周已经有分析报告，供训练页在周跑量柱状图上打标记 */
  .get("/api/ai/week-report-index", () => {
    const rows = db
      .select({ weekStart: aiWeekReports.weekStart, n: aiWeekReports.id })
      .from(aiWeekReports)
      .all();
    return rows.reduce((m: Record<string, number>, r) => { m[r.weekStart] = (m[r.weekStart] ?? 0) + 1; return m; }, {});
  })

  // ---------- 马拉松备赛 ----------
  .get("/api/race-prep", ({ query }) => {
    const q = query as Record<string, string>;
    return marathonPrep({ weeks: q.weeks ? Number(q.weeks) : 8, raceDate: q.raceDate ?? null });
  })

  .post("/api/ai/race-prep", async ({ body }) => {
    try {
      const b = (body ?? {}) as any;
      return await analyzeRacePrep({
        weeks: b.weeks ? Number(b.weeks) : 8,
        raceDate: b.raceDate ?? null,
        focus: b.focus ?? null,
      });
    } catch (e) {
      return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status: 400 });
    }
  })

  // ---------- 自建成绩预测 ----------
  .get("/api/prediction", () => {
    try {
      return buildReport();
    } catch (e) {
      return new Response(
        JSON.stringify({ error: e instanceof Error ? e.message : String(e) }),
        { status: 500 },
      );
    }
  })

  // ---------- AI ----------
  .get("/api/ai/settings", () => {
    const cfg = getAiConfig();
    const presets = getAllAiProviderPresets();
    const activeProviderId = cfg ? detectProviderId(cfg.baseUrl, cfg.provider) : null;

    const savedProviders: Record<string, any> = {};
    for (const [pid, p] of Object.entries(presets)) {
      savedProviders[pid] = {
        providerId: pid,
        provider: p.provider,
        baseUrl: p.baseUrl,
        model: p.model,
        temperature: p.temperature,
        maxTokens: p.maxTokens,
        hasKey: !!p.apiKey && !p.apiKey.includes("…") && !p.apiKey.includes("..."),
        apiKeyMasked: p.apiKey
          ? (p.apiKey.length > 10 ? `${p.apiKey.slice(0, 6)}…${p.apiKey.slice(-4)}` : "******")
          : "",
      };
    }

    if (!cfg) {
      return { configured: false, activeProviderId: null, savedProviders };
    }
    return {
      configured: true,
      activeProviderId,
      ...cfg,
      apiKey: `${cfg.apiKey.slice(0, 6)}…${cfg.apiKey.slice(-4)}`,
      savedProviders,
    };
  })

  .put("/api/ai/settings", async ({ body }) => {
    const b = body as any;
    if (!b?.baseUrl || !b?.model) {
      return new Response(JSON.stringify({ error: "baseUrl / model 都不能为空" }), { status: 400 });
    }
    const provider = b.provider === "anthropic" ? "anthropic" : "openai";
    const providerId = String(b.providerId || detectProviderId(b.baseUrl, provider));
    const isLocal = /localhost|127\.0\.0\.1|11434/.test(String(b.baseUrl));

    let apiKey = String(b.apiKey ?? "").trim();
    const isMaskedOrEmpty = !apiKey || apiKey.includes("…") || apiKey.includes("...");

    if (isMaskedOrEmpty) {
      // 1. 优先查本平台 (providerId) 自身已持久化的 preset
      const existingPreset = getAiProviderPreset(providerId);
      if (existingPreset?.apiKey && !existingPreset.apiKey.includes("…") && !existingPreset.apiKey.includes("...")) {
        apiKey = existingPreset.apiKey;
      } else {
        // 2. 检查当前活跃配置是否正好是本平台
        const activeCfg = getAiConfig();
        if (activeCfg && detectProviderId(activeCfg.baseUrl, activeCfg.provider) === providerId) {
          apiKey = activeCfg.apiKey;
        } else if (isLocal || providerId === "ollama") {
          apiKey = "ollama";
        } else {
          return new Response(
            JSON.stringify({ error: `【${providerId}】尚未保存过 API Key，请输入该平台的密钥后再保存` }),
            { status: 400 },
          );
        }
      }
    }

    const newCfg = {
      provider: provider as "openai" | "anthropic",
      baseUrl: String(b.baseUrl),
      apiKey,
      model: String(b.model),
      temperature: Number(b.temperature ?? 0.7),
      maxTokens: Number(b.maxTokens ?? 64000),
    };

    saveAiConfig(newCfg);
    saveAiProviderPreset({
      providerId,
      ...newCfg,
    });

    return { ok: true, activeProviderId: providerId };
  })

  .post("/api/ai/test", async ({ body }) => {
    try {
      const b = body as any;
      const provider = (b?.provider === "anthropic" ? "anthropic" : "openai") as "openai" | "anthropic";
      const providerId = String(b?.providerId || detectProviderId(b?.baseUrl, provider));
      const isLocal = /localhost|127\.0\.0\.1|11434/.test(String(b?.baseUrl));

      let apiKey = String(b?.apiKey ?? "").trim();
      const isMaskedOrEmpty = !apiKey || apiKey.includes("…") || apiKey.includes("...");

      if (isMaskedOrEmpty) {
        // 1. 优先查本平台 preset
        const existingPreset = getAiProviderPreset(providerId);
        if (existingPreset?.apiKey && !existingPreset.apiKey.includes("…") && !existingPreset.apiKey.includes("...")) {
          apiKey = existingPreset.apiKey;
        } else {
          // 2. 检查当前活跃配置是否正好是本平台
          const activeCfg = getAiConfig();
          if (activeCfg && detectProviderId(activeCfg.baseUrl, activeCfg.provider) === providerId) {
            apiKey = activeCfg.apiKey;
          } else if (isLocal || providerId === "ollama") {
            apiKey = "ollama";
          } else {
            return new Response(
              JSON.stringify({ error: `【${providerId}】尚未填写 API Key，请先输入密钥再测试` }),
              { status: 400 },
            );
          }
        }
      }

      const testCfg = {
        provider,
        baseUrl: String(b?.baseUrl || "https://api.openai.com/v1"),
        apiKey,
        model: String(b?.model || "gpt-4o-mini"),
        temperature: 0.3,
        maxTokens: Math.max(Number(b?.maxTokens ?? 2000), 2000),
      };
      const t0 = Date.now();
      const reply = await callModel(testCfg, "你是一个连通性测试助手。请只回复：连接成功。", "ping");
      const latencyMs = Date.now() - t0;
      return { ok: true, reply: reply.trim().slice(0, 80), latencyMs };
    } catch (e) {
      return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status: 400 });
    }
  })

  .post("/api/ai/analyze/:labelId", async ({ params, body }) => {
    try {
      const focus = (body as any)?.focus ?? null;
      return await analyzeActivity(params.labelId, focus);
    } catch (e) {
      return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status: 400 });
    }
  })

  .get("/api/ai/reports/:labelId", ({ params }) =>
    db.select().from(aiReports).where(eq(aiReports.labelId, params.labelId)).orderBy(desc(aiReports.createdAt)).all())

  .get("/api/ai/has-reports", () =>
    db.select({ labelId: aiReports.labelId, n: aiReports.id }).from(aiReports).all().reduce((m: any, r) => {
      m[r.labelId] = (m[r.labelId] ?? 0) + 1; return m;
    }, {}))

  // ---------- 生产模式：同源托管前端，因此完全不需要 CORS ----------
  .get("/*", async ({ request }) => {
    const pathname = new URL(request.url).pathname;
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");

    // 1. 本地源码运行场景：如果存在物理 web/dist 目录，优先读取热更新静态文件
    const distDir = join(import.meta.dir, "../../web/dist");
    if (existsSync(distDir)) {
      const file = Bun.file(join(distDir, rel));
      if (await file.exists()) {
        return new Response(file, {
          headers: { "Content-Type": getStaticMimeType(rel) },
        });
      }

      const index = Bun.file(join(distDir, "index.html"));
      if (await index.exists()) {
        return new Response(index, {
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
    }

    // 2. 桌面安装包 / 单文件编译场景：从内嵌静态资源表中读取
    if (EMBEDDED_DIST[rel]) {
      const item = EMBEDDED_DIST[rel];
      return new Response(Buffer.from(item.base64, "base64"), {
        headers: { "Content-Type": item.mime },
      });
    }

    // SPA 路由回退到 index.html
    if (EMBEDDED_DIST["index.html"]) {
      const item = EMBEDDED_DIST["index.html"];
      return new Response(Buffer.from(item.base64, "base64"), {
        headers: { "Content-Type": item.mime },
      });
    }

    return new Response("前端尚未构建：请在项目根目录运行 bun run build", { status: 404 });
  })

  // 只监听回环地址，不对外暴露。
  //
  // 为什么必须显式指定：这个服务**没有任何鉴权**，任何能访问到端口的人
  // 都能看到全部训练数据。Elysia 默认监听 0.0.0.0，在笔记本上意味着
  // 同一个 WiFi 下的任何设备都能直连 —— 单用户本地工具绝不能这样。
  // 需要局域网访问时可以让用户显式改 HOST，而不是默默放开。
  .listen({ port: SERVER_PORT, hostname: SERVER_HOST }, () => {
    console.log(`\n  COROS Dashboard → http://${SERVER_HOST}:${SERVER_PORT}`);
    console.log(`  （开发时前端用 Vite 代理，跨域来源：${WEB_ORIGIN}）`);
    if (SERVER_HOST !== "127.0.0.1") {
      console.log(`  ⚠ 已监听 ${SERVER_HOST}（非回环地址）。本服务无鉴权，仅在可信网络内使用。`);
    }
  });

export default app;
