import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api, type RaceDetail, type RouteFilePreview, type Race } from "../api";
import RouteProfileCard from "./RaceRouteProfile";
import RaceBriefingCard, { type RaceBriefing } from "./RaceBriefing";
import { fmtPace, formatDuration as fmtDurInput } from "../utils/format";
import { useI18n } from "../i18n";

/**
 * 距离预设。
 *
 * 为什么要预设而不是让用户手填：21.0975 和 42.195 这两个数**手打很难打对**
 * （少一位小数就变成半程，事后很难发现）。写成选项让用户点一下，
 * 写入时也保持原值不四舍五入 —— 官方距离就该是官方距离。
 * 其它项目的距离（越野、 trail、半程以外的自测）走「其他」手填。
 */
const getDistPresets = (isZh: boolean = true) => [
  { key: "5", label: isZh ? "5 公里" : "5 km", km: "5" },
  { key: "10", label: isZh ? "10 公里" : "10 km", km: "10" },
  { key: "half", label: isZh ? "半程马拉松 21.0975" : "Half Marathon 21.0975", km: "21.0975" },
  { key: "full", label: isZh ? "全程马拉松 42.195" : "Full Marathon 42.195", km: "42.195" },
];

/** 目标成绩快捷预设（数字选择，避免中英文冒号混淆） */
const getQuickGoals = (presetKey: string, kmStr: string, isZh: boolean = true) => {
  const goals: Record<string, Array<{ label: string; h: number; m: number; s: number }>> = {
    full: [
      { label: isZh ? "破3" : "Sub-3", h: 2, m: 59, s: 59 },
      { label: "3:15", h: 3, m: 15, s: 0 },
      { label: "3:30", h: 3, m: 30, s: 0 },
      { label: "3:45", h: 3, m: 45, s: 0 },
      { label: isZh ? "破4" : "Sub-4", h: 3, m: 59, s: 59 },
      { label: "4:15", h: 4, m: 15, s: 0 },
      { label: "4:30", h: 4, m: 30, s: 0 },
      { label: "5:00", h: 5, m: 0, s: 0 },
      { label: "5:30", h: 5, m: 30, s: 0 },
      { label: isZh ? "6:00(关门)" : "6:00 (Cutoff)", h: 6, m: 0, s: 0 },
    ],
    half: [
      { label: isZh ? "破130" : "Sub-1:30", h: 1, m: 29, s: 59 },
      { label: "1:35", h: 1, m: 35, s: 0 },
      { label: "1:40", h: 1, m: 40, s: 0 },
      { label: "1:45", h: 1, m: 45, s: 0 },
      { label: "1:50", h: 1, m: 50, s: 0 },
      { label: isZh ? "破2" : "Sub-2", h: 1, m: 59, s: 59 },
      { label: "2:15", h: 2, m: 15, s: 0 },
      { label: "2:30", h: 2, m: 30, s: 0 },
      { label: isZh ? "3:00(关门)" : "3:00 (Cutoff)", h: 3, m: 0, s: 0 },
    ],
    "10": [
      { label: isZh ? "破40" : "Sub-40m", h: 0, m: 39, s: 59 },
      { label: isZh ? "45分" : "45m", h: 0, m: 45, s: 0 },
      { label: isZh ? "50分" : "50m", h: 0, m: 50, s: 0 },
      { label: isZh ? "55分" : "55m", h: 0, m: 55, s: 0 },
      { label: isZh ? "破1" : "Sub-1h", h: 0, m: 59, s: 59 },
    ],
    "5": [
      { label: isZh ? "破20" : "Sub-20m", h: 0, m: 19, s: 59 },
      { label: isZh ? "22分" : "22m", h: 0, m: 22, s: 0 },
      { label: isZh ? "25分" : "25m", h: 0, m: 25, s: 0 },
      { label: isZh ? "28分" : "28m", h: 0, m: 28, s: 0 },
      { label: isZh ? "30分" : "30m", h: 0, m: 30, s: 0 },
    ],
  };
  if (goals[presetKey]) return goals[presetKey];
  const km = parseFloat(kmStr);
  if (!isNaN(km)) {
    if (km >= 35) return goals.full;
    if (km >= 18) return goals.half;
    if (km >= 8) return goals["10"];
    if (km >= 4) return goals["5"];
  }
  return [];
};

/** 路线来源选择：导入轨迹文件 或 先不填路线 */
type RouteMode = "none" | "file";

/**
 * 北京时间今天（yyyy-mm-dd）。
 *
 * 为什么不能用 toISOString()：那是 UTC。北京时间凌晨 0 点到 8 点之间，
 * UTC 还停在前一天，于是"今天"会算成昨天 —— 表现为比赛日过了午夜却还显示，
 * 或者当天训练还没被算进来。差一天在这里就是错的。
 *
 * 用 Intl 按时区格式化，不引日期库（也就一行，还能正确处理夏令时规则）。
 */
const todayBeijing = (): string =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

/**
 * 从 sourceNote 里取回导入时的文件名。
 *
 * 只认 routeSourceNote 自己写的那一种格式（"…｜来自 <文件名>"），
 * 解析不出来就返回 null 隐藏这行 —— 宁可少显示，也不要显示错名字：
 * 一个错的文件名会让人以为路线是另一场比赛的。
 */
const fileNameFromNote = (note: string | null | undefined): string | null => {
  const m = (note ?? "").match(/｜来自\s*([^｜\n]+?)\s*$/);
  return m ? m[1] : null;
};


/**
 * 解析用户输入的目标成绩。
 *
 * 关键歧义："3:00" 到底是 3 分 0 秒 还是 3 小时？
 * 用户显然是想填 3 小时。按「第一段是否 > 24」判别：
 * 超 24 的一定是分钟（185:37），不超的按小时（3:00、4:15）。
 * 同时按赛段距离做合理性校验，荒谬值直接拒绝而不是存进去算错配速。
 */
const parseDur = (t: string, km: number): number | null => {
  const v = t.trim();
  if (!v) return null;
  if (/^\d+$/.test(v)) { const n = Number(v); return n > 60 ? n : null; }

  const parts = v.split(":").map(Number);
  if (parts.some((n) => Number.isNaN(n) || n < 0)) return null;

  let sec: number;
  if (parts.length === 3) sec = parts[0] * 3600 + parts[1] * 60 + parts[2];
  else if (parts.length === 2) {
    sec = parts[0] > 24 ? parts[0] * 60 + parts[1] : parts[0] * 3600 + parts[1] * 60;
  } else return null;

  if (km > 0 && (sec < km * 150 || sec > km * 540)) return null; // 2:30/km ~ 9:00/km
  if (sec <= 0 || sec > 86400) return null;
  return Math.round(sec);
};

/**
 * 赛事设置 + 路线画像。
 *
 * 路线来源只有两条路：
 *  - 传 GPX（准，自带实测海拔）
 *  - 选内置路书（粗，DEM 估算）
 *
 * 刻意不做「自动搜路线」——搜出来的坐标无法保证准确，
 * 一个错的起点会让整条剖面失真，比没有更糟。
 */
/** 距离数值 → 预设 key；匹配不上就算「其他」 */
const presetKeyFor = (km: number | null | undefined): string => {
  if (km == null) return "other";
  const hit = getDistPresets(true).find((p) => Math.abs(Number(p.km) - Number(km)) < 0.001);
  return hit ? hit.key : "other";
};

export default function RaceSetup({
  onChanged,
}: {
  onChanged?: () => void;
}) {
  const { isZh } = useI18n();
  const [open, setOpen] = useState(false);
  const [formMode, setFormMode] = useState<"create" | "edit">("create");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [detail, setDetail] = useState<RaceDetail | null>(null);
  const [briefing, setBriefing] = useState<RaceBriefing | null>(null);
  /** 全部已登记赛事列表 */
  const [allRaces, setAllRaces] = useState<Race[]>([]);
  const [loading, setLoading] = useState(true);

  // 新建赛事。默认值保持中性 —— 不要预填任何具体赛事，
  // 否则新用户会看到一个跟他无关的目标赛事，还以为是自己的。
  const [date, setDate] = useState("");
  const [name, setName] = useState("");
  const [city, setCity] = useState("");
  const [dist, setDist] = useState("42.195");
  /** 当前选中的距离预设；选「其他」或从训练里带出非预设距离时置为 "other" */
  const [distPreset, setDistPreset] = useState<string>("full");
  // 目标成绩：时、分、秒分离选择，避免全角/半角冒号与歧义输入
  const [goalH, setGoalH] = useState<number | "">("");
  const [goalM, setGoalM] = useState<number | "">("");
  const [goalS, setGoalS] = useState<number>(0);
  /** 路线来源。默认"先不填" —— 先登记赛事是正当需求，不该逼人先有轨迹 */
  const [routeMode, setRouteMode] = useState<RouteMode>("none");
  /** 轨迹文件全文（文件框与粘贴框写同一份，谁先填谁生效） */
  const [gpxText, setGpxText] = useState("");
  /** 选中的文件名，用于回显确认选对了哪条轨迹 */
  const [routeFileName, setRouteFileName] = useState<string | null>(null);
  /** 预检结果：让用户在保存前就看到"这份文件解析出来是什么样" */
  const [preview, setPreview] = useState<RouteFilePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // 拖拽上传高亮状态
  const [dragOver, setDragOver] = useState(false);
  // 关联的那次训练（若有）
  const [labelId, setLabelId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string;
    message: string;
    onConfirm: () => void;
  } | null>(null);


  const loadBriefing = (id: number) =>
    api
      .raceBriefing(id)
      .then(setBriefing)
      .catch(() => setBriefing(null));

  const selectRace = async (id: number) => {
    setLoading(true);
    setErr(null);
    try {
      const [d] = await Promise.all([api.race(id), loadBriefing(id)]);
      setDetail(d);
      if (open && formMode === "edit") {
        const r = d.race;
        setDate(r.date);
        setName(r.name);
        setCity(r.city ?? "");
        setDist(String(r.distanceKm));
        setDistPreset(presetKeyFor(r.distanceKm));
        if (r.goalSec) {
          setGoalH(Math.floor(r.goalSec / 3600));
          setGoalM(Math.floor((r.goalSec % 3600) / 60));
          setGoalS(Math.round(r.goalSec % 60));
        } else {
          setGoalH("");
          setGoalM("");
          setGoalS(0);
        }
        setLabelId(r.labelId ?? null);
        setRouteMode(r.routeSource === "gpx" ? "file" : "none");
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const load = (preferredId?: number) => {
    setLoading(true);
    api
      .races()
      .then((list) => {
        setAllRaces(list);
        if (list.length === 0) {
          setDetail(null);
          setBriefing(null);
          return null;
        }

        const today = todayBeijing();
        const upcoming = list.filter((r) => r.date >= today).sort((a, b) => a.date.localeCompare(b.date));

        let targetId: number;
        if (preferredId && list.some((r) => r.id === preferredId)) {
          targetId = preferredId;
        } else if (upcoming.length > 0) {
          // 优先取距离今天最近的那场未来赛事
          targetId = upcoming[0].id;
        } else {
          // 没有未来赛事时，倒序取最近一场往期赛事供回顾
          const sorted = [...list].sort((a, b) => b.date.localeCompare(a.date));
          targetId = sorted[0].id;
        }

        return Promise.all([api.race(targetId).then(setDetail), loadBriefing(targetId)]);
      })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 打开新建赛事表单 */
  const openCreateForm = () => {
    setDate("");
    setName("");
    setCity("");
    setDist("42.195");
    setDistPreset("full");
    setGoalH("");
    setGoalM("");
    setGoalS(0);
    setLabelId(null);
    setRouteMode("file");
    setGpxText("");
    setRouteFileName(null);
    setPreview(null);
    setErr(null);
    setFormMode("create");
    setOpen(true);
  };

  /**
   * 打开编辑表单。编辑已登记的赛事时必须把已有值回填，
   * 否则用户改一个字段保存，别的字段全被空值冲掉。
   */
  const openEditForm = () => {
    if (!detail) return;
    const r = detail.race;
    setDate(r.date);
    setName(r.name);
    setCity(r.city ?? "");
    setDist(String(r.distanceKm));
    setDistPreset(presetKeyFor(r.distanceKm));
    if (r.goalSec) {
      setGoalH(Math.floor(r.goalSec / 3600));
      setGoalM(Math.floor((r.goalSec % 3600) / 60));
      setGoalS(Math.round(r.goalSec % 60));
    } else {
      setGoalH("");
      setGoalM("");
      setGoalS(0);
    }
    setLabelId(r.labelId ?? null);
    // 路线来源要跟着库里已有的值回填，否则打开「修改」会看到"先不填"，
    // 用户随手一存就以为把已上传的轨迹弄丢了
    setRouteMode(r.routeSource === "gpx" ? "file" : "none");
    // 文件内容不进 state 回填（库里存的是抽稀后的剖面，不是原始文件）：
    // 编辑时不重新导入就保持原样，显式选新文件才算替换
    setGpxText("");
    setRouteFileName(null);
    setPreview(null);
    setErr(null);
    setFormMode("edit");
    setOpen(true);
  };

  /**
   * 保存赛事。
   *
   * 分两种语义，不能混：
   *  - edit 模式 → 修改，走 PUT /api/races/:id，明确按 id 更新
   *  - create 模式 → 新建，走 POST /api/races
   */
  const save = async (options?: { allowReplaceSameDay?: boolean; allowClearRoute?: boolean }) => {
    setBusy(true);
    setErr(null);
    try {
      const goalSec =
        goalH !== "" || goalM !== ""
          ? Number(goalH || 0) * 3600 + Number(goalM || 0) * 60 + Number(goalS || 0)
          : null;

      const kmNum = Number(dist);
      if (goalSec !== null && !isNaN(kmNum) && kmNum > 0) {
        if (goalSec < kmNum * 100 || goalSec > kmNum * 900) {
          setErr(isZh ? "目标成绩计算出的配速超出常规范围（1:40/km ~ 15:00/km），请核对时、分、秒" : "Calculated pace from goal time is out of realistic range (1:40/km ~ 15:00/km). Please verify hours, minutes, and seconds.");
          setBusy(false);
          return;
        }
      }

      // 同一天只能参加一场 —— 保存前先提示，别让用户白填一遍
      const targetId = formMode === "edit" ? detail?.race.id : undefined;
      const sameDay = allRaces.find((r) => r.date === date && r.id !== targetId);
      if (sameDay && !options?.allowReplaceSameDay) {
        setPendingConfirm({
          title: isZh ? "同一比赛日冲突提示" : "Race Day Conflict",
          message: isZh
            ? `${date} 已经登记过「${sameDay.name}」。\n\n同一天只能参加一场。\n确定要用当前设置覆盖并替换它吗？`
            : `${date} already has registered race \"${sameDay.name}\".\n\nOnly one race per day is allowed.\nAre you sure you want to replace it?`,
          onConfirm: () => {
            setPendingConfirm(null);
            void save({ allowReplaceSameDay: true, allowClearRoute: options?.allowClearRoute });
          },
        });
        setBusy(false);
        return;
      }

      /*
       * 路线来源三选一 → 请求参数。
       *
       * "先不填路线"必须是**真的能存下来**（routeSource='none'），
       * 而不是让后端去查内置库然后报错 —— 先登记赛事、后补轨迹是正当需求。
       *
       * 编辑已有赛事时，如果用户选了"先不填"而库里本来有路线，
       * 那是一次**删除**，得先确认。其它情况一律保留原路线
       * （服务端也这么判：没提交路线字段就当"这次没提"）。
       */
      const clearingRoute =
        formMode === "edit" &&
        routeMode === "none" &&
        !!detail &&
        detail.race.routeSource !== "none" &&
        gpxText.trim().length === 0;
      if (clearingRoute && !options?.allowClearRoute) {
        setPendingConfirm({
          title: isZh ? "现有赛道路线清除提示" : "Clear Course Track",
          message: isZh
            ? "这场比赛已经有一份轨迹文件。\n\n选「先不填路线」会把它清掉，之后只能重新导入才能恢复。\n确定要清掉现有路线轨迹吗？"
            : "This race already has an uploaded course track.\n\nSelecting \"Skip for now\" will remove it.\nAre you sure you want to clear the existing course track?",
          onConfirm: () => {
            setPendingConfirm(null);
            void save({ allowReplaceSameDay: true, allowClearRoute: true });
          },
        });
        setBusy(false);
        return;
      }

      // 选了"上传/粘贴"却什么都没给：说清楚，别静默存成一条没路线的赛事
      const keepingExistingRoute =
        formMode === "edit" && !!detail && detail.race.routeSource === "gpx" && gpxText.trim().length === 0;
      if (routeMode === "file" && gpxText.trim().length === 0 && !keepingExistingRoute) {
        setErr(
          isZh
            ? "你选了「导入轨迹文件」，但还没有选文件。\n" +
              "点框选一个 .gpx（或 .kml）文件拖入，或者把内容直接粘进下方的文本框。\n" +
              "如果只是想先登记这场比赛、把路线留到之后补，把「路线来源」改成「先不填路线」就行。"
            : "You selected \"Import GPX/KML file\", but haven't selected a file yet.\n" +
              "Click or drag a .gpx (or .kml) file above, or paste raw XML below.\n" +
              "If you want to register the race first and add the course later, choose \"Skip for now\"."
        );
        setBusy(false);
        return;
      }

      const payload = {
        date,
        name,
        city: city || null,
        distanceKm: Number(dist),
        goalSec,
        // routeText 走新字段，gpx 旧字段保留兼容（服务端以 routeText 为准）
        routeText: routeMode === "file" ? gpxText || null : null,
        routeKind: "auto",
        // 文件名跟着一起提交，服务端会写进 sourceNote，
        // 编辑时才能显示"来源文件：xxx.gpx"，确认自己没导错那一条
        routeFileName: routeFileName,
        gpx: null,
        clearRoute: clearingRoute,
        labelId,
      };

      const d = formMode === "edit" && detail
        ? await api.uploadRaceRoute(detail.race.id, payload)
        : await api.createRace(payload);

      setDetail(d);
      setOpen(false);
      void loadBriefing(d.race.id);
      api.races().then(setAllRaces).catch(() => {});
      onChanged?.();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /**
   * 读一份轨迹文件：先做本地即时检查，再交给服务端预检。
   *
   * 分两步是有意的：
   *  - 本地能立刻判断的（空文件、选了 .kmz）先拦下来，**不产生任何网络请求**，
   *    用户点完文件就看到提示，不用等;
   *  - 真正判断"这份文件能不能用"必须问服务端（经纬度写反、段间跳跃、
   *    到底有没有高程这些都在服务端才判断得准），所以走 parse-route。
   *
   * 前端**不自己解析**轨迹：两份解析逻辑必然漂移，
   * 用户在预检里看到的数字必须和保存后算出来的完全一致。
   */
  const readRouteFile = async (file: File) => {
    setErr(null);
    setPreview(null);
    setPreviewing(true);
    try {
      // 后缀名的判断只用来提前给出**更具体**的提示，不能替代内容嗅探：
      // .gp 里装 KML、.kmz 改名成 .gpx 的情况都真实存在
      if (/\.kmz$/i.test(file.name)) {
        setRouteFileName(file.name);
        setGpxText("");
        setErr(
          `${file.name} 是 KMZ（压缩包），服务端读不了里面的内容。\n` +
            `请在两步路导出时改选「GPX格式」，或先解压出里面的 .kml 再选。`,
        );
        return;
      }
      if (/\.(fit|tcx|csv|zip)$/i.test(file.name)) {
        setRouteFileName(file.name);
        setGpxText("");
        setErr(
          `${file.name} 看起来不是轨迹文件（GPX/KML）。\n` +
            `请在两步路 / Strava / Garmin 里导出时选「GPX格式」。`,
        );
        return;
      }
      const text = await file.text();
      setRouteFileName(file.name);
      if (text.trim().length === 0) {
        setGpxText("");
        setErr(`${file.name} 是空文件，没有读到内容。请确认导出成功。`);
        return;
      }
      setGpxText(text);
      const p = await api.parseRouteFile({ text, fileName: file.name, routeKind: "auto" });
      setPreview(p);
      if (!p.ok) setErr(p.error ?? "这个文件解析失败");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setPreviewing(false);
    }
  };

  /** 粘贴框内容变化后同样做一次预检（只在内容够长时才查，避免每敲一个字打一次接口） */
  const onPasteChange = (text: string) => {
    setGpxText(text);
    setRouteFileName(null);
    setPreview(null);
    if (text.trim().length < 200) return;
    setPreviewing(true);
    void api
      .parseRouteFile({ text, routeKind: "auto" })
      .then((p) => {
        setPreview(p);
        if (!p.ok) setErr(p.error ?? "内容解析失败");
      })
      .catch(() => setErr("预检失败，请检查粘贴的内容是否完整"))
      .finally(() => setPreviewing(false));
  };

  const remove = async () => {
    if (!detail) return;
    setBusy(true);
    try {
      await api.deleteRace(detail.race.id);
      const remaining = allRaces.filter((r) => r.id !== detail.race.id);
      setAllRaces(remaining);
      onChanged?.();
      if (remaining.length > 0) {
        const today = todayBeijing();
        const upcoming = remaining.filter((r) => r.date >= today).sort((a, b) => a.date.localeCompare(b.date));
        const nextId = upcoming.length > 0 ? upcoming[0].id : remaining[remaining.length - 1].id;
        await selectRace(nextId);
      } else {
        setDetail(null);
        setBriefing(null);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  function renderForm() {
    const distPresets = getDistPresets(isZh);
    const quickGoals = getQuickGoals(distPreset, dist, isZh);
    const currentGoalSec =
      goalH !== "" || goalM !== ""
        ? Number(goalH || 0) * 3600 + Number(goalM || 0) * 60 + Number(goalS || 0)
        : null;
    const kmNum = parseFloat(dist);
    const pacePreview =
      currentGoalSec && !isNaN(kmNum) && kmNum > 0
        ? (isZh ? `≈ 配速 ${fmtPace(currentGoalSec / kmNum)}/km` : `≈ Pace ${fmtPace(currentGoalSec / kmNum)}/km`)
        : null;

    return (
      <div style={{ marginTop: 14, padding: 14, border: "1px solid var(--border)", borderRadius: 8 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <strong style={{ fontSize: 14 }}>
            {formMode === "create" ? (isZh ? "添加新赛事" : "Add Target Race") : (isZh ? `修改赛事信息（${detail?.race.name ?? ""}）` : `Edit Race (${detail?.race.name ?? ""})`)}
          </strong>
          <button
            type="button"
            onClick={() => setOpen(false)}
            style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-faint)", fontSize: 16 }}
            aria-label={isZh ? "关闭" : "Close"}
          >
            ✕
          </button>
        </div>

        <div className="grid g4" style={{ marginBottom: 10 }}>
          <label className="stat">
            <span className="label">{isZh ? "比赛日期" : "Race Date"}</span>
            <input
              value={date}
              onChange={(e) => setDate(e.target.value)}
              type="date"
              style={{ width: "100%" }}
            />
          </label>
          <label className="stat">
            <span className="label">{isZh ? "赛事名称" : "Race Name"}</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={isZh ? "2026 XX 马拉松" : "2026 XX Marathon"} />
          </label>
          <label className="stat">
            <span className="label">{isZh ? "城市" : "City"}</span>
            <input value={city} onChange={(e) => setCity(e.target.value)} placeholder={isZh ? "城市，如 深圳" : "City, e.g. Boston"} />
          </label>
          <label className="stat">
            <span className="label">{isZh ? "距离" : "Distance"}</span>
            <select
              value={distPreset}
              onChange={(e) => {
                const key = e.target.value;
                setDistPreset(key);
                const hit = distPresets.find((p) => p.key === key);
                // 选「其他」时保留当前值让用户接着改，不要清空
                if (hit) setDist(hit.km);
              }}
            >
              {distPresets.map((p) => (
                <option key={p.key} value={p.key}>{p.label}</option>
              ))}
              <option value="other">{isZh ? "其他（自定义）" : "Custom Distance"}</option>
            </select>
            {distPreset === "other" && (
              <input
                value={dist}
                onChange={(e) => setDist(e.target.value)}
                placeholder={isZh ? "公里数，如 25" : "Distance in km, e.g. 25"}
                style={{ marginTop: 6 }}
              />
            )}
          </label>
        </div>
        <div className="grid g4" style={{ marginBottom: 10, alignItems: "start" }}>
          <div className="stat" style={{ gridColumn: "span 2" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", minHeight: 22, marginBottom: 4 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span className="label" style={{ margin: 0 }}>目标成绩（选填）</span>
                {pacePreview && (
                  <span className="pill info" style={{ fontSize: 11, fontWeight: 600 }}>
                    {pacePreview}
                  </span>
                )}
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                {quickGoals.length > 0 && (
                  <select
                    value=""
                    onChange={(e) => {
                      const idx = Number(e.target.value);
                      if (!isNaN(idx) && quickGoals[idx]) {
                        const q = quickGoals[idx];
                        setGoalH(q.h);
                        setGoalM(q.m);
                        setGoalS(q.s);
                      }
                    }}
                    style={{ fontSize: 11, padding: "2px 6px", borderRadius: 5, maxWidth: 125, height: 23, cursor: "pointer" }}
                    title="从经典目标档位中快速选择"
                  >
                    <option value="">快捷档位 ▾</option>
                    {quickGoals.map((q, idx) => (
                      <option key={q.label} value={idx}>
                        {q.label}
                      </option>
                    ))}
                  </select>
                )}
                {(goalH !== "" || goalM !== "" || goalS !== 0) && (
                  <button
                    type="button"
                    className="pill"
                    onClick={(e) => {
                      e.preventDefault();
                      setGoalH("");
                      setGoalM("");
                      setGoalS(0);
                    }}
                    title={isZh ? "清空目标成绩" : "Clear goal time"}
                    style={{ cursor: "pointer", padding: "1px 6px", fontSize: 11 }}
                  >
                    {isZh ? "清空" : "Clear"}
                  </button>
                )}
              </div>
            </div>

            {/* 时、分、秒 直接数字输入框（告别 60 项超长下拉） */}
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <div style={{ flex: 1, position: "relative", display: "flex", alignItems: "center" }}>
                <input
                  type="number"
                  min="0"
                  max="24"
                  value={goalH}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    if (raw === "") {
                      setGoalH("");
                    } else {
                      const val = Math.min(24, Math.max(0, parseInt(raw, 10) || 0));
                      setGoalH(val);
                      if (goalM === "") setGoalM(0);
                    }
                  }}
                  placeholder={isZh ? "时" : "hr"}
                  style={{ textAlign: "center", paddingRight: 24 }}
                />
                <span style={{ position: "absolute", right: 8, fontSize: 11, color: "var(--muted)", pointerEvents: "none" }}>
                  {isZh ? "时" : "h"}
                </span>
              </div>

              <span style={{ color: "var(--text-faint)", fontWeight: "bold" }}>:</span>

              <div style={{ flex: 1, position: "relative", display: "flex", alignItems: "center" }}>
                <input
                  type="number"
                  min="0"
                  max="59"
                  value={goalM}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    if (raw === "") {
                      setGoalM("");
                    } else {
                      const val = Math.min(59, Math.max(0, parseInt(raw, 10) || 0));
                      setGoalM(val);
                      if (goalH === "") setGoalH(0);
                    }
                  }}
                  placeholder={isZh ? "分" : "min"}
                  style={{ textAlign: "center", paddingRight: 24 }}
                />
                <span style={{ position: "absolute", right: 8, fontSize: 11, color: "var(--muted)", pointerEvents: "none" }}>
                  {isZh ? "分" : "m"}
                </span>
              </div>

              <span style={{ color: "var(--text-faint)", fontWeight: "bold" }}>:</span>

              <div style={{ flex: 1, position: "relative", display: "flex", alignItems: "center" }}>
                <input
                  type="number"
                  min="0"
                  max="59"
                  value={goalH === "" && goalM === "" && goalS === 0 ? "" : goalS}
                  onChange={(e) => {
                    const raw = e.target.value.trim();
                    if (raw === "") {
                      setGoalS(0);
                    } else {
                      const val = Math.min(59, Math.max(0, parseInt(raw, 10) || 0));
                      setGoalS(val);
                    }
                  }}
                  placeholder={isZh ? "秒" : "sec"}
                  style={{ textAlign: "center", paddingRight: 24 }}
                />
                <span style={{ position: "absolute", right: 8, fontSize: 11, color: "var(--muted)", pointerEvents: "none" }}>
                  {isZh ? "秒" : "s"}
                </span>
              </div>
            </div>

            {quickGoals.length > 0 ? (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 6, alignItems: "center", minHeight: 22 }}>
                <span style={{ fontSize: 11, color: "var(--text-faint)", marginRight: 2 }}>{isZh ? "常用成绩:" : "Presets:"}</span>
                {quickGoals.map((q) => {
                  const isMatch = goalH === q.h && goalM === q.m && goalS === q.s;
                  return (
                    <button
                      key={q.label}
                      type="button"
                      className={`pill ${isMatch ? "accent" : ""}`}
                      onClick={(e) => {
                        e.preventDefault();
                        setGoalH(q.h);
                        setGoalM(q.m);
                        setGoalS(q.s);
                      }}
                      style={{ cursor: "pointer", fontSize: 11, padding: "2px 7px" }}
                    >
                      {q.label}
                    </button>
                  );
                })}
              </div>
            ) : (
              <span className="hint" style={{ margin: 0, marginTop: 6, minHeight: 22, display: "flex", alignItems: "center" }}>
                {isZh ? "可直接输入时、分、秒，留空表示不设目标" : "Enter hours, minutes, seconds. Leave empty for no goal"}
              </span>
            )}
          </div>

          <label className="stat" style={{ gridColumn: "span 2" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", minHeight: 22 }}>
              <span className="label" style={{ margin: 0 }}>{isZh ? "路线来源" : "Route Source"}</span>
            </div>
            <select value={routeMode} onChange={(e) => setRouteMode(e.target.value as RouteMode)}>
              <option value="file">{isZh ? "导入轨迹文件（GPX / KML，推荐）" : "Import GPS track file (GPX / KML, recommended)"}</option>
              <option value="none">{isZh ? "先不填路线（之后可补）" : "Skip route for now (can add later)"}</option>
            </select>
            <span className="hint" style={{ margin: 0, marginTop: 6, minHeight: 22, display: "flex", alignItems: "center" }}>
              {routeMode === "file"
                ? (isZh ? "导入轨迹自动生成海拔剖面与分段配速" : "Import track to auto-generate elevation profile & pacing")
                : (isZh ? "先登记赛事信息，之后随时可在详情中补传轨迹" : "Register race details first; track can be uploaded anytime")}
            </span>
          </label>
        </div>

        {routeMode === "file" && (
          <div className="stat" style={{ display: "block", marginBottom: 10 }}>
            {formMode === "edit" && detail && detail.race.routeSource === "gpx" && (
              <div className="banner info" style={{ marginBottom: 10, lineHeight: 1.6 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                  <strong>
                    {isZh ? "✓ 已绑定轨迹" : "✓ Track linked"}{fileNameFromNote(detail.race.sourceNote) ? `：${fileNameFromNote(detail.race.sourceNote)}` : ""}
                  </strong>
                  <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
                    {isZh ? "不重新上传将保留原轨迹；选新文件或粘新内容将自动覆盖" : "Existing track will be retained unless overwritten"}
                  </span>
                </div>
                {detail.profile && (
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4 }}>
                    {detail.profile.distanceKm != null ? `${detail.profile.distanceKm} km` : ""}
                    {detail.profile.gainM != null ? (isZh ? ` · 爬升 ${detail.profile.gainM} m` : ` · Gain ${detail.profile.gainM} m`) : ""}
                    {detail.profile.eleMin != null ? (isZh ? ` · 海拔 ${detail.profile.eleMin}–${detail.profile.eleMax} m` : ` · Elev ${detail.profile.eleMin}–${detail.profile.eleMax} m`) : ""}
                    {detail.profile.profile?.length ? (isZh ? ` · ${detail.profile.profile.length} 个剖面采样点` : ` · ${detail.profile.profile.length} sample points`) : ""}
                  </div>
                )}
              </div>
            )}
            <span className="label">{isZh ? "导入轨迹文件" : "Import Track File"}</span>
            <div
              className={`dropzone ${dragOver ? "drag-over" : ""}`}
              onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                const f = e.dataTransfer.files?.[0];
                if (f) void readRouteFile(f);
              }}
              style={{
                border: `2px dashed ${dragOver ? "var(--accent)" : "var(--border)"}`,
                borderRadius: 8,
                padding: "16px 12px",
                textAlign: "center",
                background: dragOver ? "color-mix(in srgb, var(--accent) 8%, transparent)" : "var(--bg-subtle, rgba(0,0,0,0.02))",
                transition: "all .15s ease",
                cursor: "pointer",
                marginBottom: 8,
              }}
              onClick={() => {
                const el = document.getElementById("race-route-file-input");
                el?.click();
              }}
            >
              <input
                id="race-route-file-input"
                type="file"
                accept=".gpx,.kml"
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void readRouteFile(f);
                  e.target.value = "";
                }}
              />
              <div style={{ fontSize: 13, fontWeight: 500, color: "var(--text)" }}>
                {dragOver
                  ? (isZh ? "松开鼠标即可导入轨迹文件" : "Drop to import track file")
                  : (isZh ? "点击选择文件，或将 .gpx / .kml 拖拽至此处" : "Click to select or drag .gpx / .kml file here")}
              </div>
              <div style={{ fontSize: 11.5, color: "var(--text-faint)", marginTop: 4 }}>
                {isZh ? "支持两步路 / Strava / Garmin 导出的 GPX 或 KML 轨迹（自带实测海拔）" : "Supports GPX or KML tracks exported from Strava / Garmin / COROS (includes elevation)"}
              </div>
              {routeFileName && (
                <div style={{ fontSize: 12, marginTop: 8, color: "var(--good)" }}>
                  {isZh ? "已选文件：" : "Selected file: "}<strong>{routeFileName}</strong>
                </div>
              )}
              {previewing && <div className="hint" style={{ marginTop: 6 }}>{isZh ? "正在核对文件…" : "Validating file…"}</div>}
            </div>

            {preview && preview.ok && (
              <div className="banner info" style={{ marginTop: 8, lineHeight: 1.7 }}>
                {isZh
                  ? `已解析：${preview.distanceKm} km ／ 累计爬升 ${preview.gainM} m ／ ${preview.pointCount} 个点`
                  : `Parsed: ${preview.distanceKm} km / Gain ${preview.gainM} m / ${preview.pointCount} points`}
                {preview.profilePointCount && preview.profilePointCount !== preview.pointCount
                  ? (isZh ? `（剖面图画 ${preview.profilePointCount} 个点）` : ` (${preview.profilePointCount} profile points)`)
                  : ""}
                <br />
                {isZh ? "海拔来源：" : "Elevation source: "}{preview.kind === "kml" ? (isZh ? "KML 轨迹" : "KML track") : (isZh ? "GPX 实测" : "GPX GPS")}（±5-10m）
                {preview.coarseSpacing && preview.sampleSpacingM ? (
                  <>
                    <br />
                    <strong style={{ color: "var(--warn, #d9a441)" }}>
                      {isZh ? `这份轨迹采样较稀（平均每点 ${preview.sampleSpacingM} 米）` : `Course track sampling is coarse (avg ${preview.sampleSpacingM}m per point)`}
                    </strong>
                    <br />
                    {isZh ? "起伏落在采样点之间就丢了，上面的爬升很可能偏低。能导出更密的轨迹最好（手表调到 1 秒或实时模式）。" : "Micro-undulations may be missed. High-frequency 1s recording is recommended."}
                  </>
                ) : (
                  ""
                )}
                {dist && Number(dist) > 0 && preview.distanceKm != null &&
                  (() => {
                    const drift = Math.abs(preview.distanceKm - Number(dist)) / Number(dist);
                    if (drift <= 0.005) return null;
                    const big = drift > 0.05;
                    return (
                      <>
                        <br />
                        <span style={{ color: "var(--warn)" }}>
                          ⚠ {isZh ? `文件距离与目标项目距离差 ${(drift * 100).toFixed(1)}%。` : `Track distance differs from race target by ${(drift * 100).toFixed(1)}%. `}
                          {big
                            ? (isZh ? `这已经「不是」 GPS 漂移能解释的范围（通常 ±0.5% 以内）——请确认这个文件是否对应当前距离项目。` : `This exceeds standard GPS drift range (±0.5%). Please verify this file matches the intended distance. `)
                            : (isZh ? `属于 GPS 漂移的常见范围。` : `Within normal GPS drift range. `)}
                          {isZh ? `这里填的仍按设定距离 ${dist} km 计算，剖面图横轴用文件自身的距离。` : `Calculations use configured ${dist} km; chart displays track file distance.`}
                        </span>
                      </>
                    );
                  })()}
              </div>
            )}
            {preview && !preview.ok && (
              <div className="banner error" style={{ marginTop: 8, whiteSpace: "pre-wrap", lineHeight: 1.7 }}>
                {preview.error}
              </div>
            )}

            <label className="stat" style={{ display: "block", marginTop: 10 }}>
              <span className="label">{isZh ? "或粘贴 GPX / KML 内容" : "Or Paste GPX / KML XML"}</span>
              <textarea
                value={gpxText}
                onChange={(e) => onPasteChange(e.target.value)}
                placeholder={
                  formMode === "edit" && detail && detail.race.routeSource === "gpx"
                    ? (isZh ? "粘贴新的轨迹内容会覆盖现在这份。不粘贴就是保留。" : "Pasting new track XML will overwrite current track. Leave empty to retain.")
                    : (isZh ? "手机上只有文本、或者要排查解析问题时，可以直接把文件内容粘到这里" : "Paste raw GPX/KML file contents directly here")
                }
                style={{ minHeight: 80, fontFamily: "ui-monospace, monospace", fontSize: 11 }}
              />
              <span className="hint">
                {isZh ? "文件框与粘贴框写的是同一份内容，谁先填谁生效。" : "File selector and paste area write to the same buffer."}
                {formMode === "edit" && detail && detail.race.routeSource === "gpx" && gpxText.trim().length === 0 &&
                  (isZh ? "（这场赛事已有轨迹文件，不选新文件直接保存会保留原来的。）" : " (Existing track file will be kept if unchanged.)")}
              </span>
            </label>
          </div>
        )}

        {routeMode === "none" && (
          <div className="hint" style={{ margin: "0 0 10px", lineHeight: 1.7 }}>
            {isZh
              ? "先把赛事登记下来就好，路线之后随时能补 —— 到时候在卡片右上角点「上传轨迹文件」，或点「修改」回到这里导入。现在不填路线不影响其它功能，只是不会有赛道剖面与爬升。"
              : "Register race information first; track files can be uploaded anytime later to generate elevation profiles."}
          </div>
        )}

        <div style={{ display: "flex", gap: 10, marginTop: 14 }}>
          <button className="sync-btn" style={{ maxWidth: 160 }} onClick={() => void save()} disabled={busy}>
            {busy ? (isZh ? "保存中…" : "Saving…") : formMode === "create" ? (isZh ? "创建赛事" : "Create Race") : (isZh ? "保存修改" : "Save Changes")}
          </button>
          <button className="sync-btn" style={{ maxWidth: 120 }} onClick={() => setOpen(false)}>
            {isZh ? "取消" : "Cancel"}
          </button>
        </div>
      </div>
    );
  }

  if (loading && !detail) {
    // 路线分析要查 DEM 高程，可能耗时几秒 —— 必须给占位，
    // 否则用户看到的是一片空白，会以为功能坏了
    return (
      <div className="card" style={{ marginBottom: 14 }}>
        <h3 className="card-title">{isZh ? "目标赛事" : "Target Race"}</h3>
        <div className="hint" style={{ marginTop: 8 }}>{isZh ? "正在载入赛事与路线数据…" : "Loading race and course profile…"}</div>
        <div className="skeleton" style={{ marginTop: 12, height: 22, width: "55%" }} />
        <div className="skeleton" style={{ marginTop: 10, height: 14, width: "35%" }} />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="card" style={{ marginBottom: 14 }}>
        <h3 className="card-title">{isZh ? "目标赛事" : "Target Race"}</h3>
        <p className="card-sub">{isZh ? "设置你要参加的比赛，系统会自动分析赛道爬升并给出配速方案。" : "Register your target race to automatically analyze elevation profile and pace strategy."}</p>
        {err && <div className="banner error" style={{ marginTop: 10 }}>{err}</div>}
        <button className="sync-btn" style={{ marginTop: 10, maxWidth: 200 }} onClick={openCreateForm}>
          {isZh ? "+ 添加赛事" : "+ Add Race"}
        </button>
        {open && renderForm()}
      </div>
    );
  }

  const today = todayBeijing();
  const upcomingRaces = allRaces
    .filter((r) => r.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  const pastRaces = allRaces
    .filter((r) => r.date < today)
    .sort((a, b) => b.date.localeCompare(a.date));
  const isViewingPast = detail.race.date < today;

  return (
    <>
    <div className="card" style={{ marginBottom: 14 }}>
      {/* 顶部赛事切换器与操作栏：左侧未来目标赛事下拉 + 右侧往期赛事下拉 + 添加赛事 */}
      <div className="race-selector-bar">
        <div className="race-selector-left" style={{ flexWrap: "wrap", gap: 10 }}>
          <div className="race-selector-header">
            <span style={{ fontSize: 13, color: "var(--text-dim)", whiteSpace: "nowrap" }}>{isZh ? "目标赛事：" : "Target Race:"}</span>
            <button
              type="button"
              className="pill accent mobile-only-btn"
              onClick={openCreateForm}
              style={{ cursor: "pointer", border: "none", fontWeight: 600 }}
            >
              {isZh ? "+ 添加赛事" : "+ Add Race"}
            </button>
          </div>
          {upcomingRaces.length > 0 ? (
            <select
              className="race-selector-select"
              value={isViewingPast ? "" : detail.race.id}
              onChange={(e) => {
                const id = Number(e.target.value);
                if (id) void selectRace(id);
              }}
              style={{ padding: "6px 12px", fontSize: 13 }}
            >
              {isViewingPast && (
                <option value="" disabled>
                  {isZh ? "— 选择未来目标赛事 —" : "— Select upcoming race —"}
                </option>
              )}
              {upcomingRaces.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.date} · {r.name} ({r.distanceKm}km)
                </option>
              ))}
            </select>
          ) : (
            <span style={{ fontSize: 13, color: "var(--text-dim)" }}>
              {isZh ? "暂无未来目标赛事" : "No upcoming races"}
            </span>
          )}
          {pastRaces.length > 0 && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <span style={{ fontSize: 13, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
                {isZh ? `往期赛事 (${pastRaces.length})：` : `Past (${pastRaces.length}):`}
              </span>
              <select
                className="race-selector-select"
                value={isViewingPast ? detail.race.id : ""}
                onChange={(e) => {
                  const id = Number(e.target.value);
                  if (id) void selectRace(id);
                }}
                style={{ padding: "6px 12px", fontSize: 13, color: isViewingPast ? "var(--strong)" : "var(--text-dim)" }}
              >
                {!isViewingPast && (
                  <option value="" disabled>
                    {isZh ? "选择往期赛事回顾…" : "Review past race…"}
                  </option>
                )}
                {pastRaces.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.date} · {r.name} ({r.distanceKm}km)
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        <button
          type="button"
          className="pill accent desktop-only-btn"
          onClick={openCreateForm}
          style={{ cursor: "pointer", border: "none", fontWeight: 600, flexShrink: 0 }}
        >
          {isZh ? "+ 添加赛事" : "+ Add Race"}
        </button>
      </div>

      {/* 当前选中的具体赛事标题与操作（仅保留修改与删除，轨迹导入统一在修改表单中操作） */}
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, padding: "12px 0 6px", borderTop: "1px solid var(--border)" }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 2 }}>
            <h3 className="card-title" style={{ margin: 0, wordBreak: "break-word" }}>{detail.race.name}</h3>
            {isViewingPast && (
              <span
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: "var(--surface-2)",
                  color: "var(--text-dim)",
                  border: "1px solid var(--border)",
                  fontWeight: 600,
                }}
              >
                {isZh ? "往期赛事" : "Past Race"}
              </span>
            )}
            {isViewingPast && upcomingRaces.length > 0 && (
              <button
                type="button"
                className="pill"
                onClick={() => void selectRace(upcomingRaces[0].id)}
                style={{ cursor: "pointer", border: "none", fontSize: 11 }}
              >
                {isZh ? `回到最近目标：${upcomingRaces[0].name}` : `Back to ${upcomingRaces[0].name}`}
              </button>
            )}
          </div>
          <p className="card-sub" style={{ margin: 0 }}>
            {detail.race.date} · {detail.race.distanceKm} km
            {detail.race.goalSec ? (isZh ? ` · 目标 ${fmtDurInput(detail.race.goalSec)}` : ` · Goal ${fmtDurInput(detail.race.goalSec)}`) : ""}
          </p>
          {/* 未填路线要显式标出来：不标的话用户看到"没有剖面图"会以为功能坏了 */}
          {detail.race.routeSource === "none" && (
            <span className="pill" style={{ display: "inline-block", marginTop: 6, fontSize: 11 }}>
              {isZh ? "未填路线 · 爬升还没算" : "No route uploaded · Elevation pending"}
            </span>
          )}
        </div>
        <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
          <button className="pill" onClick={openEditForm} style={{ cursor: "pointer", border: "none", background: "none" }}>
            {isZh ? "修改" : "Edit"}
          </button>
          {!confirmDelete ? (
            <button
              className="pill"
              onClick={() => setConfirmDelete(true)}
              style={{ cursor: "pointer", border: "none", background: "none", color: "var(--warn)" }}
            >
              {isZh ? "删除" : "Delete"}
            </button>
          ) : (
            <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <span style={{ fontSize: 12, color: "var(--warn)", fontWeight: 500 }}>{isZh ? "确定删除？" : "Confirm delete?"}</span>
              <button
                className="pill"
                onClick={() => { setConfirmDelete(false); void remove(); }}
                style={{ cursor: "pointer", background: "var(--warn)", color: "#fff", border: "none" }}
              >
                {isZh ? "确定" : "Confirm"}
              </button>
              <button
                className="pill"
                onClick={() => setConfirmDelete(false)}
                style={{ cursor: "pointer", border: "none", background: "none" }}
              >
                {isZh ? "取消" : "Cancel"}
              </button>
            </span>
          )}
        </div>
      </div>

      {err && <div className="banner error" style={{ marginTop: 10 }}>{err}</div>}
      {busy && <div className="banner info" style={{ marginTop: 10 }}>{isZh ? "处理中…" : "Processing…"}</div>}

      {open && renderForm()}

      <RouteProfileCard d={detail} />

      {briefing ? (
        <RaceBriefingCard d={briefing} onChanged={() => loadBriefing(briefing.race.id)} />
      ) : (
        <div className="spin" style={{ display: "block", margin: "18px 0" }} />
      )}

      {/* 确认提示弹窗 (替换原生 confirm，完美适配 macOS / Windows) */}
      {pendingConfirm && typeof document !== "undefined" && createPortal(
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0, 0, 0, 0.6)",
            backdropFilter: "blur(4px)",
            WebkitBackdropFilter: "blur(4px)",
            zIndex: 9999,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPendingConfirm(null);
          }}
        >
          <div
            className="card"
            style={{
              width: "100%",
              maxWidth: 460,
              background: "var(--surface)",
              borderRadius: "var(--radius-lg, 12px)",
              border: "1px solid var(--border)",
              boxShadow: "0 24px 48px rgba(0, 0, 0, 0.35)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                padding: "16px 20px",
                borderBottom: "1px solid var(--border)",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                background: "var(--surface-2)",
              }}
            >
              <div style={{ fontSize: 16, fontWeight: 700, color: "var(--text)" }}>
                {pendingConfirm.title}
              </div>
              <button
                className="btn sm"
                onClick={() => setPendingConfirm(null)}
                style={{ padding: "4px 8px" }}
              >
                ✕
              </button>
            </div>
            <div style={{ padding: "20px", fontSize: 13.5, color: "var(--text)", lineHeight: 1.7, whiteSpace: "pre-wrap" }}>
              {pendingConfirm.message}
            </div>
            <div
              style={{
                padding: "14px 20px",
                borderTop: "1px solid var(--border)",
                display: "flex",
                justifyContent: "flex-end",
                gap: 10,
                background: "var(--surface-2)",
              }}
            >
              <button className="btn" onClick={() => setPendingConfirm(null)}>
                {isZh ? "取消" : "Cancel"}
              </button>
              <button
                className="btn primary"
                onClick={pendingConfirm.onConfirm}
              >
                {isZh ? "确定" : "Confirm"}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
    </>
  );

}
