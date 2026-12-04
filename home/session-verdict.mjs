// session-verdict.mjs — the session verdict: "Plenty of room" … "Time to hand over", from one
// snapshot-shaped object. PURE: no clock, no environment, no file I/O.
//
// TWO READERS, ONE RULE. /handover-check's fact sheet (home/handover-facts.mjs) reads it off the
// status line's saved snapshot; `/f-stats` (statusline.mjs --table) reads it off the snapshot object
// table mode builds in memory. Both pass the same keys, so the Verdict row and the fact sheet's
// headline cannot disagree about a given snapshot.
//
// The headline level is the max of three components; cold never touches it:
//   quality — the absolute token band (`ctxAbsState`) and the window fill (`fillPct`);
//   cost    — the forecast next-leg $ (`nextLegUsd`) on the two dollar floors' three-rung ladder;
//   wall    — the distance to auto-compaction (`toCompact`, `windowSize`, `autoCompactOff`).
// A sub-agent share of the run's spend of one third or more tails the headline text.
//
// Keys read: ctxAbsState, fillPct, nextLegUsd, toCompact, windowSize, autoCompactOff, nAgents,
// agentsUsd, costUsd, runStartCostUsd. A missing fill or distance reads as level 0.

import { psRound } from './_sl-compat.mjs';

const MID = '·';

// The two dollar floors ARE the cost verdict — a three-rung ladder on the forecast next-leg $:
// below FINE → rung 0 (plenty of room) · FINE to STEEP → rung 2 (wind down soon) · at/above STEEP
// → rung 3 (time to hand over). A missing forecast reads as rung 0.
export const COST_FLOOR_FINE = 0.28;
export const COST_FLOOR_STEEP = 0.45;
// The fill band says "near the auto-compact wall" within this share of the window (ruling 2026-10-14).
export const NEAR_WALL_LEAD = 0.10;

export const HEADLINE_TEXTS = ['Plenty of room', 'Getting deeper', 'Wind down soon', 'Time to hand over'];

export function sessionVerdict(s) {
  // ---- WALL (auto-compact on, distance and window known) ----
  // "near" = the distance is at most NEAR_WALL_LEAD of the window (Florian's ruling 2026-10-14,
  // "Yes, warn within 10% of the wall"); "at"/"past" = toCompact 0 / negative. null when there is no
  // wall to read (auto-compact off, or the distance or the window is missing).
  const winSize = Number(s.windowSize);
  const wallKnown = s.autoCompactOff !== true && typeof s.toCompact === 'number' && winSize > 0;
  const wallState = !wallKnown ? null
    : s.toCompact < 0 ? 'past'
      : s.toCompact === 0 ? 'at'
        : s.toCompact <= winSize * NEAR_WALL_LEAD ? 'near' : 'clear';
  // Florian's ruling 2026-10-14 ("A, wall caps the headline"): a near wall holds the headline at
  // "Wind down soon" or above; at or past it the headline is "Time to hand over".
  const wLevel = ({ near: 2, at: 3, past: 3 })[wallState] ?? 0;

  // ---- QUALITY ----
  const absState = String(s.ctxAbsState);
  const rotLevel = ({ pristine: 0, green: 0, yellow: 1, orange: 2, red: 3 })[absState] ?? 0;
  const fillLevel = s.fillPct == null ? 0 : (Number(s.fillPct) < 50 ? 0 : (Number(s.fillPct) < 70 ? 2 : 3));
  const qLevel = Math.max(rotLevel, fillLevel);

  // ---- COST: the money, and only the money — the forecast next-leg $ on the floors' ladder ----
  const nextUsd = s.nextLegUsd != null ? Number(s.nextLegUsd) : null;
  let cLevelRaw;
  if (nextUsd == null || nextUsd < COST_FLOOR_FINE) cLevelRaw = 0;
  else if (nextUsd < COST_FLOOR_STEEP) cLevelRaw = 1;
  else cLevelRaw = 2;
  const cLevel = ({ 0: 0, 1: 2 })[cLevelRaw] ?? 3;

  const level = Math.max(qLevel, cLevel, wLevel);
  const polarity = level <= 1 ? '+' : '-';
  // The driver names the wall only when the wall alone raised the level; otherwise cost vs quality.
  const driver = wLevel > Math.max(qLevel, cLevel) ? 'wall'
    : (cLevel > qLevel ? 'cost' : (qLevel > cLevel ? 'quality' : 'both'));

  // ---- the sub-agent tail ----
  // The run's spend: the total minus the amount carried from earlier runs (runStartCostUsd, present
  // only when a resume restored an earlier total), floored at 0.
  const runStartCost = Number(s.runStartCostUsd) > 0 ? Number(s.runStartCostUsd) : 0;
  const runSpend = runStartCost > 0 ? Math.max(0, Number(s.costUsd) - runStartCost) : Number(s.costUsd);
  // Proportional to the share of the run's spend: <1/3 = minor · 1/3–1/2 = headline tail · ≥1/2 = lead.
  const agentShare = (Number(s.nAgents) > 0 && s.agentsUsd != null && runSpend > 0) ? Number(s.agentsUsd) / runSpend : null;
  const agentPct = agentShare != null ? psRound(agentShare * 100) : null;
  const agentTier = agentShare == null ? 'none' : (agentShare >= 0.5 ? 'lead' : (agentShare >= (1 / 3) ? 'headline' : 'minor'));
  let text = HEADLINE_TEXTS[level];
  if (agentTier === 'headline' || agentTier === 'lead') text += ` ${MID} sub-agents are ${agentPct}% of spend`;

  return {
    level, text, polarity, driver,
    qLevel, cLevel, wLevel, rotLevel, fillLevel,
    wallKnown, wallState, absState, nextUsd,
    runStartCost, runSpend, agentShare, agentPct, agentTier,
  };
}
