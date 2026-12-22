import { Fragment, useEffect, useState } from "react";
import { apiUrl } from "../api";
import { fmtP, fmtT } from "../charts";
import { IconGauge, IconLayers, IconStopwatch, IconTrend } from "../icons";
import { useI18n } from "../i18n";

type Report = {
  generatedAt: number;
  age: number;
  hrMax: number;
  threshold: { paceSec: number; hr: number; samples: number; r2: number; method: string };
  exponent: { k: number; spread: number; pairs: number; note: string };
  climb: {
    penaltySecPerKm: number | null; penaltyPct: number | null; note: string;
    model: { costSecPerRate: number; r2: number; samples: number; rateSd: number; usable: boolean };
    bands: {
      hrLo: number; hrHi: number;
      climbingPaceSec: number | null; flatPaceSec: number | null;
      penaltySecPerKm: number | null; nClimbing: number; nFlat: number;
    }[];
  };
  terrainSplit: {
    terrain: string; label: string; count: number; distanceKm: number;
    durationSec: number; elevGain: number; sharePct: number; avgClimbRate: number;
  }[];
  anchors: any[];
  weeklyKm: number;
  longestActual: { km: number; sec: number; date: string; paceSec: number } | null;
  fatigue: {
    score: number;
    level: number;
    label: string;
    levelLabel: string;
    tone: "good" | "warn" | "bad";
    components: {
      key: string; label: string; raw: number; normalized: number; weight: number;
      /** false = 该信号没有区分度，未参与计分，权重已转给其它分量 */
      active: boolean; note: string;
    }[];
    summary: string;
    reliability: "高" | "中" | "低";
    reliabilityNote: string;
    series: { date: string; score: number; load: number }[];
  };
  predictions: {
    distanceKm: number; name: string; seconds: number; paceSec: number;
    low: number; high: number; officialSeconds: number | null; deltaVsOfficial: number | null;
    models: { model: string; label: string; seconds: number; weight: number; basis: string; tier: "A" | "B" | "C"; caveat?: string }[];
    groundTruth: {
      actualKm: number; actualSec: number; date: string; impliedSec: number; deltaPct: number;
    } | null;
    confidence: string; confidenceNote: string;
  }[];
  zones: { name: string; purpose: string; paceSec: number; hr: number; range: string; color: string }[];
  official: { vo2max: number | null; runningLevel: number | null; thresholdPaceSec: number | null; pred5kSec: number | null; pred10kSec: number | null; predHalfSec: number | null; predMarathonSec: number | null };
  meta: { activitiesAnalyzed: number; lapsAnalyzed: number; lapsDropped: number; dateRange: [string, string] | null; anchorCount: number };
  candidateCounts: Record<string, number>;
};

const getTierDesc = (isZh: boolean): Record<string, { label: string; color: string; desc: string }> => ({
  A: { label: isZh ? "A 级" : "Tier A", color: "var(--accent)", desc: isZh ? "长距离锚点：训练强度≈比赛强度，外推最可信" : "Long-distance: Training intensity ≈ race effort, highest reliability" },
  B: { label: isZh ? "B 级" : "Tier B", color: "var(--warn)", desc: isZh ? "阈值/中等距离锚点：需要模型外推" : "Threshold/Mid-distance: Extrapolated via models" },
  C: { label: isZh ? "C 级" : "Tier C", color: "var(--text-faint)", desc: isZh ? "短距离锚点：训练中的短距离几乎不是全力，系统性偏保守" : "Short-distance: Workouts rarely full-out, conservatively weighted" },
});

const FATIGUE_LABEL_EN: Record<string, string> = {
  "状态充沛": "Fresh",
  "正常": "Optimal",
  "轻度疲劳": "Mild Fatigue",
  "中度疲劳": "Fatigued",
  "高度疲劳": "Overload",
  "疲劳很低": "Very Low Fatigue",
  "疲劳较低": "Low Fatigue",
  "疲劳适中": "Moderate Fatigue",
  "疲劳较高": "High Fatigue",
  "极度疲劳": "Severe Fatigue",
};

const FATIGUE_COMP_LABEL_EN: Record<string, string> = {
  "负荷累积": "Acute Load",
  "恢复不足": "Insufficient Recovery",
  "累积压力": "Accumulated Stress",
};

function formatFatigueText(text: string | undefined, isZh: boolean): string {
  if (!text) return "";
  if (isZh) return text;
  return text
    .replace(/负荷与恢复处于平衡状态。?/g, "Training load and recovery are well balanced.")
    .replace(/近期训练刺激处于平稳恢复区间。?/g, "Recent training stimulus is within steady recovery zone.")
    .replace(/活动\s*(\d+)\s*天\s*\/\s*休息\s*(\d+)\s*天[，,]\s*静息心率\s*(\d+)\s*天\s*\((\d+)\s*个取值\)[，,]\s*覆盖充分。?/g,
      "$1 active days / $2 rest days, resting HR $3 days ($4 readings), adequate coverage.")
    .replace(/累积负荷\s*(\d+)\s*对\s*(\d+)\s*天活动日基线\s*(\d+)\s*\(([^)]+)\)[，,]\s*当日负荷\s*(\d+)/g,
      "Cumulative load $1 vs $2d active baseline $3 ($4), today's load $5")
    .replace(/近\s*(\d+)\s*天静息心率中位\s*(\d+bpm)[，,]\s*基线\s*(\d+bpm)\s*\(([^)]+)\)/g,
      "Past $1d resting HR median $2, baseline $3 ($4)")
    .replace(/最近没有连续高负荷\s*\(阈值\s*(\d+)\)/g,
      "No consecutive high-load days recently (threshold $1)");
}

const DIST_NAME_EN: Record<string, string> = {
  "5 公里": "5 km",
  "10 公里": "10 km",
  "15 公里": "15 km",
  "半程马拉松": "Half Marathon",
  "全程马拉松": "Marathon",
};

const ZONE_NAME_EN: Record<string, string> = {
  "轻松跑": "Easy (E)",
  "马拉松配速": "Marathon Pace (M)",
  "半马配速": "Half Marathon (HMP)",
  "阈值配速": "Threshold (T)",
  "间歇配速": "Intervals (I)",
};

const ZONE_PURPOSE_EN: Record<string, string> = {
  "恢复性跑量，能正常说话": "Recovery mileage, conversational rhythm",
  "比赛日目标强度": "Race day target cruising effort",
  "MP 跑训练，比 MP 快 5~10 秒": "Threshold tempo, 5-10s faster than MP",
  "乳酸阈值，约 30 分钟比赛强度": "Lactate threshold, ~30-60 min race effort",
  "5K 比赛强度，仅短间歇": "5K race effort, short VO2max intervals",
};

function formatCalibMethod(text: string | undefined, isZh: boolean): string {
  if (!text) return "";
  if (isZh) return text;
  return text
    .replace(/有氧区间稳健回归\s*\(配速\s*([^,]+)[,，]\s*n=(\d+)[,，]\s*R²=([^)]+)\)/g,
      "Robust aerobic regression (Pace $1, n=$2, R²=$3)")
    .replace(/同强度层内\s*(\d+)\s*组配对[，,]\s*中位\s*k=([^\s(]+)\s*\(四分位宽\s*([^)]+)\)[，,]\s*偏理论\s*([^\s]+)\s*([^\s]+)/g,
      "$1 paired sets at equal intensity, median k=$2 (IQR $3), $5 vs theoretical $4");
}

export default function Prediction() {
  const { isZh } = useI18n();
  const TIER_DESC = getTierDesc(isZh);
  const [d, setD] = useState<Report | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openModels, setOpenModels] = useState<string | null>(null);

  useEffect(() => {
    fetch(apiUrl("/api/prediction"))
      .then((r) => r.json())
      .then((j) => (j.error ? setErr(j.error) : setD(j)))
      .catch((e) => setErr(String(e)));
  }, []);

  if (err) return <div className="banner error">{err}</div>;
  if (!d) return <div><div className="skeleton skeleton-hero" /><div className="skeleton skeleton-row" /><div className="skeleton skeleton-row" /><div className="skeleton skeleton-row" /></div>;

  return (
    <>
      <div className="banner info">
        {isZh
          ? "这页的预测完全基于你自己的真实训练数据独立计算，不依赖单一手表的封闭评分。做法是：从全品牌训练中提取连续跑出的最好成绩作为基准锚点，再用多个经典运动生理学模型加权合成。下方每个数字都可以展开看它是怎么来的。"
          : "These predictions are calibrated directly from your real training activities across all devices. We extract continuous best efforts as anchor points and synthesize them through classical exercise physiology models."}
      </div>

      <div className="grid g4" style={{ marginBottom: 14 }}>
        <div className="card stat-card">
          <div className="stat">
            <span className="label"><IconGauge size={15} />{isZh ? "自建阈值配速" : "Threshold Pace"}</span>
            <span className="value num" style={{ color: "var(--accent)" }}>{fmtP(d.threshold.paceSec)}<span className="unit">/km</span></span>
            <span className="hint">{d.official.thresholdPaceSec ? (isZh ? `官方参照 ${fmtP(d.official.thresholdPaceSec)}/km` : `Official ref ${fmtP(d.official.thresholdPaceSec)}/km`) : (isZh ? "多品牌实测拟合" : "Multi-brand regression")}</span>
          </div>
        </div>
        <div className="card stat-card">
          <div className="stat">
            <span className="label"><IconTrend size={15} />{isZh ? "你的 Riegel 指数 k" : "Riegel Exponent (k)"}</span>
            <span className="value num">{d.exponent.k.toFixed(3)}</span>
            <span className="hint">{isZh ? `理论值 1.06，${d.exponent.pairs} 组配对拟合` : `Standard 1.06, ${d.exponent.pairs} pairs fit`}</span>
          </div>
        </div>
        <div className="card stat-card">
          <div className="stat">
            <span className="label"><IconLayers size={15} />{isZh ? "参与计算的锚点" : "Calibration Anchors"}</span>
            <span className="value num">{d.meta.anchorCount}<span className="unit">{isZh ? "个距离档" : " distances"}</span></span>
            <span className="hint">{isZh ? `${d.meta.activitiesAnalyzed} 次训练 / ${d.meta.lapsAnalyzed} 段（滤噪 ${d.meta.lapsDropped}）` : `${d.meta.activitiesAnalyzed} runs / ${d.meta.lapsAnalyzed} laps (filtered ${d.meta.lapsDropped})`}</span>
          </div>
        </div>
        <div className="card stat-card">
          <div className="stat">
            <span className="label"><IconStopwatch size={15} />{isZh ? "数据区间" : "Data Window"}</span>
            <span className="value num" style={{ fontSize: 17 }}>{d.meta.dateRange?.[0]}<br />{d.meta.dateRange?.[1]}</span>
            <span className="hint">{isZh ? `年龄 ${d.age} 岁，推算最大心率 ${d.hrMax.toFixed(0)} bpm` : `Age ${d.age}, estimated max HR ${d.hrMax.toFixed(0)} bpm`}</span>
          </div>
        </div>
      </div>

      {/* 疲劳指数：预测说「能力上限在哪」，这个说「现在离上限有多远」 */}
      {d.fatigue && (
        <div className="card" style={{ marginBottom: 14 }}>
          <h3 className="card-title">
            {isZh ? "疲劳指数" : "Fatigue Index"}
            <span className={`pill ${d.fatigue.tone}`} style={{ marginLeft: 10 }}>
              {isZh ? d.fatigue.label : (FATIGUE_LABEL_EN[d.fatigue.label] || d.fatigue.label)}
            </span>
            <span className="pill" style={{ marginLeft: 6 }}>
              {isZh ? `可信度 ${d.fatigue.reliability}` : `Reliability: ${d.fatigue.reliability === "高" ? "High" : d.fatigue.reliability === "中" ? "Med" : "Low"}`}
            </span>
          </h3>
          <p className="card-sub">
            {isZh
              ? "由三项合成：负荷累积（7 天指数加权 vs 28 天基线）、恢复不足（静息心率相对基线的抬升）、累积压力（连续高负荷天数）。仅纳入具备生理区分度与连续性的指标动态加权；若夜间佩戴天数较少（如静息心率/睡眠不连续），模型会自动降权并平滑补偿，确保疲劳评分不失真。"
              : "Synthesized from 3 components: Acute-to-Chronic Load (7d EWMA vs 28d baseline), Insufficient Recovery (resting HR elevation above baseline), and Accumulated Stress (consecutive high-load days)."}
          </p>

          <div style={{ display: "flex", gap: 22, alignItems: "center", flexWrap: "wrap", marginTop: 14 }}>
            {/* 主分数：百分比刻度 */}
            <div style={{ minWidth: 260, flex: "1 1 260px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--text-faint)", marginBottom: 6 }}>
                <span>{isZh ? "0 · 状态充沛" : "0 · Fresh"}</span>
                <span>50</span>
                <span>{isZh ? "100 · 过度负荷" : "100 · Overload"}</span>
              </div>
              <div style={{ height: 12, background: "var(--bg-2)", borderRadius: 6, overflow: "hidden", position: "relative" }}>
                {/* 底色分级 */}
                <div style={{
                  position: "absolute", inset: 0, display: "flex",
                }}>
                  <div style={{ flex: 25, background: "rgba(52,211,153,.14)" }} />
                  <div style={{ flex: 20, background: "rgba(250,204,21,.12)" }} />
                  <div style={{ flex: 17, background: "rgba(251,146,60,.14)" }} />
                  <div style={{ flex: 18, background: "rgba(248,113,113,.16)" }} />
                  <div style={{ flex: 20, background: "rgba(239,68,68,.2)" }} />
                </div>
                <div style={{
                  position: "absolute", left: 0, top: 0, bottom: 0,
                  width: `${d.fatigue.score}%`,
                  background: d.fatigue.tone === "good" ? "var(--good)" : d.fatigue.tone === "warn" ? "var(--warn)" : "var(--bad)",
                  opacity: 0.85, transition: "width .3s",
                }} />
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 8, alignItems: "baseline" }}>
                <span className="num" style={{ fontSize: 28, fontWeight: 700, color: `var(--${d.fatigue.tone})` }}>
                  {d.fatigue.score}<span style={{ fontSize: 13, opacity: .55 }}>/100</span>
                </span>
                <span className="hint">{formatFatigueText(d.fatigue.reliabilityNote, isZh)}</span>
              </div>
            </div>

            {/* 1–10 分刻度 */}
            <div style={{ minWidth: 210, flex: "0 1 210px" }}>
              <div style={{ fontSize: 11, color: "var(--text-faint)", marginBottom: 6 }}>{isZh ? "1–10 分" : "Scale 1–10"}</div>
              <div style={{ display: "flex", gap: 3 }}>
                {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                  <div key={n} style={{
                    flex: 1, height: 30, borderRadius: 4, display: "flex", alignItems: "center",
                    justifyContent: "center", fontSize: 12, fontWeight: 700,
                    background: n <= d.fatigue!.level
                      ? `var(--${d.fatigue!.tone})`
                      : "var(--bg-2)",
                    color: n <= d.fatigue!.level ? "#0b1a10" : "var(--text-faint)",
                    opacity: n <= d.fatigue!.level ? 0.88 : 1,
                  }}>{n}</div>
                ))}
              </div>
              <div className="hint" style={{ marginTop: 6 }}>
                {d.fatigue.level}/10 · {isZh ? d.fatigue.levelLabel : (FATIGUE_LABEL_EN[d.fatigue.levelLabel] || d.fatigue.levelLabel)}
              </div>
            </div>
          </div>

          <div className="hint" style={{ marginTop: 12, marginBottom: 4 }}>{formatFatigueText(d.fatigue.summary, isZh)}</div>

          {/* 分量拆解 */}
          <div className="grid g3" style={{ marginTop: 12 }}>
            {d.fatigue.components.map((c) => (
              <div key={c.key} style={{
                border: "1px solid var(--border)", borderRadius: 8, padding: 10,
                opacity: c.active ? 1 : 0.6,
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
                  <strong style={{ fontSize: 13 }}>
                    {isZh ? c.label : (FATIGUE_COMP_LABEL_EN[c.label] || c.label)}
                    {!c.active && <span className="hint" style={{ marginLeft: 6, fontWeight: 400 }}>{isZh ? "· 未计入" : "· Inactive"}</span>}
                  </strong>
                  <span className="hint">{isZh ? "权重 " : "Weight "}{(c.weight * 100).toFixed(0)}%</span>
                </div>
                <div style={{ height: 5, background: "var(--bg-2)", borderRadius: 3, overflow: "hidden", marginBottom: 7 }}>
                  <div style={{
                    width: `${Math.round(c.normalized * 100)}%`, height: "100%",
                    background: c.active ? "var(--warn)" : "var(--border)",
                  }} />
                </div>
                <div className="hint">{formatFatigueText(c.note, isZh)}</div>
              </div>
            ))}
          </div>

          {/* 近 14 天趋势 */}
          {d.fatigue.series.length > 2 && (
            <div style={{ marginTop: 14 }}>
              <div className="hint" style={{ marginBottom: 8 }}>
                {isZh
                  ? `近 ${d.fatigue.series.length} 天趋势（柱高 = 疲劳指数，柱下数字 = 当日自算负荷；0 = 休息日）`
                  : `Past ${d.fatigue.series.length} days (Bar = Fatigue score, Sub-number = Daily load; 0 = Rest day)`}
              </div>
              <div style={{
                display: "flex", gap: 6, alignItems: "flex-end",
                height: 88, paddingBottom: 2, borderBottom: "1px solid var(--border)",
              }}>
                {d.fatigue.series.map((s) => (
                  <div key={s.date} style={{
                    flex: 1, height: "100%", display: "flex",
                    flexDirection: "column", justifyContent: "flex-end", alignItems: "center",
                  }} title={isZh ? `${s.date}｜疲劳 ${s.score}｜负荷 ${s.load}` : `${s.date} | Fatigue ${s.score} | Load ${s.load}`}>
                    <div className="hint num" style={{ fontSize: 9, marginBottom: 2, opacity: .7 }}>{s.score}</div>
                    <div style={{
                      width: "72%", maxWidth: 30,
                      height: `${Math.max(4, (s.score / 100) * 62)}px`,
                      background: s.score < 30 ? "var(--good)" : s.score < 60 ? "var(--warn)" : "var(--bad)",
                      opacity: .82, borderRadius: "3px 3px 0 0",
                      transition: "height .3s",
                    }} />
                    <div className="hint num" style={{ fontSize: 9, marginTop: 3 }}>{s.load}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      <div className="card" style={{ marginBottom: 14 }}>
        <h3 className="card-title">{isZh ? "爬升、地形与温湿度修正" : "Elevation, Terrain & Weather Adjustment"}</h3>
        <p className="card-sub">
          {isZh ? (
            <>
              阈值配速和上方所有预测用的都是<strong>平路 + 气候等效配速</strong>：先用你历史数据拟合出的爬升代价
              （每 1 m/km 爬升多耗 <strong>{d.climb.model.costSecPerRate.toFixed(2)} s/km</strong>，
              {d.climb.model.samples} 段样本、R²={d.climb.model.r2.toFixed(2)}）
              把爬升路段的配速折算回平路，再做回归。所以起伏路段配速慢不会被误判成体能退步。
              {(d as any).heatAdjustment?.enabled && (
                <>
                  {" "}同时，模型已对 <strong>{(d as any).heatAdjustment.adjustedActivities}</strong> 场湿热/低温室外训练做了保守的热应激折算（平均修正 <strong>{(d as any).heatAdjustment.avgAppliedPenaltyPct}%</strong>），避免高温高湿压低真实能力评估。
                </>
              )}
            </>
          ) : (
            <>
              Predictions and threshold paces use <strong>grade &amp; weather-adjusted pace</strong>: climbing cost (extra <strong>{d.climb.model.costSecPerRate.toFixed(2)} s/km</strong> per 1 m/km climb, {d.climb.model.samples} segments, R²={d.climb.model.r2.toFixed(2)}) is normalized before regression.
              {(d as any).heatAdjustment?.enabled && (
                <>
                  {" "}Conservative heat adjustment was also applied to <strong>{(d as any).heatAdjustment.adjustedActivities}</strong> hot/cold outdoor runs (avg <strong>{(d as any).heatAdjustment.avgAppliedPenaltyPct}%</strong>).
                </>
              )}
            </>
          )}
        </p>

        <div className="grid g3" style={{ marginTop: 12, marginBottom: 14 }}>
          <div className="stat">
            <span className="label">{isZh ? "爬升短板" : "Climb Penalty"}</span>
            <span className="value num" style={{ color: d.climb.penaltyPct != null && d.climb.penaltyPct > 8 ? "var(--warn)" : "var(--accent)" }}>
              {d.climb.penaltySecPerKm != null ? `+${d.climb.penaltySecPerKm.toFixed(0)}` : "—"}
              <span className="unit">s/km</span>
            </span>
            <span className="hint">
              {d.climb.penaltyPct != null
                ? (isZh ? `同心率下爬升比平路慢 ${d.climb.penaltyPct.toFixed(1)}%` : `Climb is ${d.climb.penaltyPct.toFixed(1)}% slower vs flat at same HR`)
                : (isZh ? "样本不足" : "Insufficient samples")}
            </span>
          </div>
          <div className="stat">
            <span className="label">{isZh ? "爬升代价系数" : "Grade Cost Factor"}</span>
            <span className="value num" style={{ fontSize: 20 }}>
              {d.climb.model.costSecPerRate.toFixed(2)}<span className="unit">s/(m/km)</span>
            </span>
            <span className="hint">
              {d.climb.model.usable
                ? (isZh ? `11 m/km 路段 ≈ 慢 ${(d.climb.model.costSecPerRate * 11).toFixed(0)} s/km` : `11 m/km grade ≈ +${(d.climb.model.costSecPerRate * 11).toFixed(0)} s/km`)
                : (isZh ? "地形变化不足，已退回不修正" : "Insufficient elevation variation")}
            </span>
          </div>
          <div className="stat">
            <span className="label">{isZh ? "爬升率噪声阈值" : "Noise Threshold"}</span>
            <span className="value num" style={{ fontSize: 20 }}>&lt; 1<span className="unit">m/km</span></span>
            <span className="hint">{isZh ? "低于此值按操场平路处理（气压计噪声）" : "Below this threshold treated as flat track (barometer noise)"}</span>
          </div>
        </div>

        <h4 style={{ margin: "4px 0 8px", fontSize: 13, color: "var(--text-dim)" }}>
          {isZh ? "同心率下的爬升 vs 平路配速" : "Grade-Adjusted Pace vs Flat at Equal HR"}
        </h4>
        <table>
          <thead>
            <tr>
              <th>{isZh ? "心率区间" : "HR Zone"}</th>
              <th>{isZh ? "爬升路段配速" : "Climbing Pace"}</th>
              <th>{isZh ? "平路配速" : "Flat Pace"}</th>
              <th>{isZh ? "爬升代价" : "Climb Penalty"}</th>
              <th>{isZh ? "样本（爬升/平路）" : "Samples (Climb/Flat)"}</th>
            </tr>
          </thead>
          <tbody>
            {d.climb.bands.map((b) => (
              <tr key={`${b.hrLo}-${b.hrHi}`}>
                <td>{b.hrLo}–{b.hrHi} bpm</td>
                <td className="num">{fmtP(b.climbingPaceSec)} /km</td>
                <td className="num">{fmtP(b.flatPaceSec)} /km</td>
                <td className="num" style={{ color: "var(--warn)", fontWeight: 600 }}>
                  {b.penaltySecPerKm != null ? `+${b.penaltySecPerKm.toFixed(0)} s/km` : "—"}
                </td>
                <td className="num" style={{ color: "var(--text-faint)" }}>
                  {b.nClimbing} / {b.nFlat}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <h4 style={{ margin: "16px 0 8px", fontSize: 13, color: "var(--text-dim)" }}>
          {isZh ? "训练量的地形分布" : "Terrain Distribution of Mileage"}
        </h4>
        <table>
          <thead>
            <tr>
              <th>{isZh ? "地形" : "Terrain"}</th>
              <th>{isZh ? "次数" : "Activities"}</th>
              <th>{isZh ? "距离" : "Distance"}</th>
              <th>{isZh ? "占比" : "Share"}</th>
              <th>{isZh ? "累计爬升" : "Elevation Gain"}</th>
              <th>{isZh ? "平均爬升率" : "Avg Climb Rate"}</th>
            </tr>
          </thead>
          <tbody>
            {d.terrainSplit.map((t) => (
              <tr key={t.terrain}>
                <td>
                  <span className="pill" style={{ color: t.terrain === "flat" ? "var(--z2)" : "var(--warn)", borderColor: "var(--border-strong)" }}>
                    {isZh ? t.label : (t.terrain === "flat" ? "Flat" : "Rolling")}
                  </span>
                </td>
                <td className="num">{t.count}</td>
                <td className="num">{t.distanceKm} km</td>
                <td className="num">{t.sharePct}%</td>
                <td className="num">{t.elevGain.toLocaleString()} m</td>
                <td className="num">{t.avgClimbRate} m/km</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <h3 className="card-title">{isZh ? "日常综合训练能力预测（跨品牌实测多模型集成）" : "Training Performance Predictions (Multi-Model Ensemble)"}</h3>
        <p className="card-sub">
          {isZh
            ? "基于日常乳酸阈值、间歇及训练拉练数据加权集成。日常长距离多为轻松跑（LSD），外推相对保守，反映日常体能基线；特定赛事的实战预测请前往「赛事」查看备赛简报。点任意一行可展开查看子模型构成。"
            : "Calibrated from continuous best efforts across daily logs. LSD runs are conservately weighted to reflect baseline aerobic capacity. Click any row to expand model weights."}
        </p>
        <table>
          <thead>
            <tr>
              <th>{isZh ? "距离" : "Distance"}</th>
              <th>{isZh ? "日常综合预测" : "Ensemble Pred"}</th>
              <th>{isZh ? "配速" : "Pace"}</th>
              <th>{isZh ? "可信区间" : "Confidence Range"}</th>
              <th>{isZh ? "信心" : "Confidence"}</th>
              <th>{isZh ? "实测校验" : "Actual Check"}</th>
              <th>{isZh ? "官方参照" : "Official Ref"}</th>
              <th>{isZh ? "差异" : "Delta"}</th>
            </tr>
          </thead>
          <tbody>
            {d.predictions.map((p) => {
              const delta = p.deltaVsOfficial;
              const pct = delta != null && p.officialSeconds ? (delta / p.officialSeconds) * 100 : null;
              const isOpen = openModels === String(p.distanceKm);
              return (
                <Fragment key={p.distanceKm}>
                  <tr
                    className={`clickable ${isOpen ? "open" : ""}`}
                    onClick={() => setOpenModels(isOpen ? null : String(p.distanceKm))}
                    title={isOpen ? (isZh ? "点击收起模型明细" : "Click to collapse details") : (isZh ? "点击展开模型明细" : "Click to expand details")}
                  >
                    <td>{isZh ? p.name : (DIST_NAME_EN[p.name] || p.name)}</td>
                    <td className="num" style={{ color: "var(--accent)", fontWeight: 600 }}>{fmtT(p.seconds)}</td>
                    <td className="num">{fmtP(p.paceSec)}</td>
                    <td className="num" style={{ color: "var(--text-faint)" }}>{fmtT(p.low)} ~ {fmtT(p.high)}</td>
                    <td>
                      <span className={`pill ${p.confidence === "高" ? "good" : p.confidence === "中" ? "warn" : "bad"}`}>
                        {p.confidence === "高" ? (isZh ? "高" : "High") : p.confidence === "中" ? (isZh ? "中" : "Med") : (isZh ? "低" : "Low")}
                      </span>
                    </td>
                    {/* 实测交叉校验：预测 vs 真实跑出来的配速 */}
                    <td className="num" style={{
                      color: p.groundTruth
                        ? Math.abs(p.groundTruth.deltaPct) < 3 ? "var(--good)"
                          : Math.abs(p.groundTruth.deltaPct) < 6 ? "var(--warn)" : "var(--bad)"
                        : "var(--text-faint)",
                    }}>
                      {p.groundTruth
                        ? `${p.groundTruth.deltaPct > 0 ? "+" : ""}${p.groundTruth.deltaPct.toFixed(1)}%`
                        : "—"}
                    </td>
                    <td className="num">{p.officialSeconds ? fmtT(p.officialSeconds) : "—"}</td>
                    <td className="num" style={{ color: pct == null ? undefined : Math.abs(pct) < 2 ? "var(--good)" : Math.abs(pct) < 5 ? "var(--warn)" : "var(--bad)" }}>
                      {pct == null ? "—" : `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`}
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="expanded-detail-row">
                      <td colSpan={8}>
                        <div className="prediction-detail-box">
                          <div className="hint" style={{ marginBottom: 10 }}>{p.confidenceNote}</div>
                          {p.groundTruth && (
                            <div className="ground-truth-box">
                              <strong>{isZh ? "实测交叉校验" : "Cross-Validation"}</strong>：
                              {isZh
                                ? `你在 ${p.groundTruth.date} 跑过 ${p.groundTruth.actualKm.toFixed(2)}km，用时 ${fmtT(p.groundTruth.actualSec)}（${fmtP(p.groundTruth.actualSec / p.groundTruth.actualKm)}/km）。按这个配速折算到${p.name}是 `
                                : `On ${p.groundTruth.date} you completed ${p.groundTruth.actualKm.toFixed(2)}km in ${fmtT(p.groundTruth.actualSec)} (${fmtP(p.groundTruth.actualSec / p.groundTruth.actualKm)}/km). Extrapolated to ${p.name} is `}
                              <strong className="num">{fmtT(p.groundTruth.impliedSec)}</strong>，
                              {isZh ? "本模型预测 " : "model predicts "}
                              <strong className="num">{fmtT(p.seconds)}</strong>，
                              <span style={{
                                color: Math.abs(p.groundTruth.deltaPct) < 3 ? "var(--good)"
                                  : Math.abs(p.groundTruth.deltaPct) < 6 ? "var(--warn)" : "var(--bad)",
                              }}>
                                {isZh
                                  ? ` 相差 ${p.groundTruth.deltaPct > 0 ? "+" : ""}${p.groundTruth.deltaPct.toFixed(1)}%`
                                  : ` diff ${p.groundTruth.deltaPct > 0 ? "+" : ""}${p.groundTruth.deltaPct.toFixed(1)}%`}
                              </span>。
                            </div>
                          )}
                          <table className="detail-table">
                            <thead>
                              <tr>
                                <th>{isZh ? "锚点层级" : "Tier"}</th>
                                <th>{isZh ? "模型" : "Model"}</th>
                                <th>{isZh ? "预测" : "Prediction"}</th>
                                <th>{isZh ? "权重" : "Weight"}</th>
                                <th>{isZh ? "依据" : "Basis"}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {p.models.map((m) => (
                                <tr key={m.model}>
                                  <td style={{ color: TIER_DESC[m.tier].color, whiteSpace: "nowrap" }}>{TIER_DESC[m.tier].label}</td>
                                  <td style={{ textAlign: "left", whiteSpace: "nowrap" }}>{m.label}</td>
                                  <td className="num">{fmtT(m.seconds)}</td>
                                  <td className="num">{m.weight.toFixed(2)}</td>
                                  <td style={{ textAlign: "left", color: "var(--text-faint)", fontSize: 11.5, whiteSpace: "normal" }}>
                                    {m.basis}
                                    {m.caveat && <div style={{ color: "var(--warn)", marginTop: 3 }}>⚠ {m.caveat}</div>}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                          <div className="legend" style={{ marginTop: 8 }}>
                            {Object.entries(TIER_DESC).map(([k, v]) => (
                              <div className="legend-item" key={k}>
                                <span className="legend-swatch" style={{ background: v.color }} />
                                <strong style={{ color: v.color }}>{v.label}</strong> {v.desc}
                              </div>
                            ))}
                          </div>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="grid g2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3 className="card-title">{isZh ? "训练区间（由你的阈值配速反推）" : "Training Zones (Derived from Threshold)"}</h3>
          <p className="card-sub">{isZh ? "心率由「心率 = a + b × 配速」的实测回归换算，不是拍的" : "Heart rate mapped via linear regression (HR = a + b × Pace) from workouts"}</p>
          <table>
            <thead><tr><th>{isZh ? "训练类型" : "Zone"}</th><th>{isZh ? "配速" : "Pace"}</th><th>{isZh ? "预估心率" : "Est. HR"}</th><th>{isZh ? "用途" : "Target"}</th></tr></thead>
            <tbody>
              {d.zones.map((z) => (
                <tr key={z.name}>
                  <td><span className="pill" style={{ color: z.color, borderColor: "var(--border-strong)" }}>{isZh ? z.name : (ZONE_NAME_EN[z.name] || z.name)}</span></td>
                  <td className="num" style={{ color: z.color, fontWeight: 600 }}>{fmtP(z.paceSec)}/km</td>
                  <td className="num" style={{ color: "var(--hr)" }}>{z.hr ? `${z.hr.toFixed(0)} bpm` : "—"}</td>
                  <td style={{ textAlign: "left", color: "var(--text-dim)", fontSize: 12 }}>{isZh ? z.purpose : (ZONE_PURPOSE_EN[z.purpose] || z.purpose)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="card">
          <h3 className="card-title">{isZh ? "算法参数是怎么来的" : "Calibration Methodology"}</h3>
          <table>
            <tbody>
              <tr>
                <td style={{ textAlign: "left", color: "var(--text-dim)" }}>{isZh ? "阈值配速" : "Threshold Pace"}</td>
                <td className="num" style={{ textAlign: "left", whiteSpace: "normal" }}>{formatCalibMethod(d.threshold.method, isZh)}</td>
              </tr>
              <tr>
                <td style={{ textAlign: "left", color: "var(--text-dim)" }}>{isZh ? "个人 k 值" : "Individual k-Exponent"}</td>
                <td className="num" style={{ textAlign: "left", whiteSpace: "normal" }}>{formatCalibMethod(d.exponent.note, isZh)}</td>
              </tr>
              <tr>
                <td style={{ textAlign: "left", color: "var(--text-dim)" }}>{isZh ? "为什么不用短距离" : "Why discount short efforts?"}</td>
                <td className="num" style={{ textAlign: "left", whiteSpace: "normal" }}>
                  {isZh
                    ? "训练里的「最快 1 公里/5 公里」通常只是间歇课的一组，跑完还有余力，拿它当锚点会系统性低估你的短距离能力。所以短距离锚点只给 C 级权重。"
                    : "Fast 1km/5km efforts in daily logs are often just interval reps with reserve in the tank. Using them as anchors would underestimate true capacity, so they receive Tier C weights."}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h3 className="card-title">{isZh ? "锚点明细：每个距离的最佳连续成绩" : "Calibration Anchors: Continuous Best Efforts"}</h3>
        <p className="card-sub">
          {isZh
            ? "所有成绩均取自单次跑步中一口气不间断跑完的最佳区间。系统不会跳过间歇休息去强行拼凑碎片（例如「10 组 1km 间歇跑」不会被剔除休息强行拼成 10 公里成绩），确保每个锚点都是货真价实的持续耐力表现。"
            : "Extracted strictly from continuous, unbroken efforts within a single workout. Rest periods between interval sets are never skipped or stitched together, ensuring authentic endurance metrics."}
        </p>
        <table>
          <thead>
            <tr>
              <th>{isZh ? "目标距离" : "Target Dist"}</th>
              <th>{isZh ? "实际跑出" : "Logged Dist"}</th>
              <th>{isZh ? "用时" : "Time"}</th>
              <th>{isZh ? "配速" : "Pace"}</th>
              <th>{isZh ? "平均心率" : "Avg HR"}</th>
              <th>{isZh ? "日期" : "Date"}</th>
              <th>{isZh ? "当日负荷" : "Load"}</th>
              <th>{isZh ? "候选数" : "Candidates"}</th>
              <th>{isZh ? "层级" : "Tier"}</th>
            </tr>
          </thead>
          <tbody>
            {d.anchors.map((e) => {
              const tier = e.targetKm >= 15 ? "A" : e.targetKm >= 8 ? "B" : "C";
              return (
                <tr key={e.targetKm}>
                  <td>
                    {e.targetKm >= 42.195 ? (isZh ? "全程马拉松" : "Marathon") : e.targetKm >= 21.0975 ? (isZh ? "半程马拉松" : "Half Marathon") : `${e.targetKm} km`}
                  </td>
                  <td className="num">{e.actualKm.toFixed(2)} km</td>
                  <td className="num">{fmtT(e.seconds)}</td>
                  <td className="num">{fmtP(e.paceSec)}</td>
                  <td className="num">{e.avgHr.toFixed(0)}</td>
                  <td style={{ color: "var(--text-faint)" }}>{e.date}</td>
                  <td className="num" style={{ color: "var(--text-faint)" }}>{e.loadThatDay ?? "—"}</td>
                  <td className="num" style={{ color: "var(--text-faint)" }}>{d.candidateCounts[String(e.targetKm)] ?? 1}</td>
                  <td>
                    <span
                      className="pill"
                      style={{ color: TIER_DESC[tier].color }}
                      title={`${tier} 级（${tier === "A" ? "≥15km" : tier === "B" ? "8~15km" : "<8km"}）：${TIER_DESC[tier].desc}`}
                    >
                      {TIER_DESC[tier].label}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="legend" style={{ marginTop: 12, display: "flex", flexWrap: "wrap", gap: 14 }}>
          {Object.entries(TIER_DESC).map(([k, v]) => (
            <div className="legend-item" key={k} style={{ fontSize: 12 }}>
              <span className="legend-swatch" style={{ background: v.color }} />
              <strong style={{ color: v.color }}>{v.label}</strong>（{k === "A" ? "≥15km" : k === "B" ? "8~15km" : "<8km"}）：{v.desc}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
