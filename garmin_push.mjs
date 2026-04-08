#!/usr/bin/env node
/**
 * Push cycling workouts from a Claude Coach training plan to Garmin Connect.
 *
 * Usage:
 *   node garmin_push.mjs plan.json                # push today's workout
 *   node garmin_push.mjs plan.json 2026-04-09     # push specific date
 *   node garmin_push.mjs plan.json --dry-run      # preview without pushing
 *   node garmin_push.mjs plan.json --serve         # HTTP server mode
 */

import { readFileSync, existsSync, mkdirSync } from "fs";
import { join } from "path";
import { createInterface } from "readline";
import { createServer } from "http";
import {
  GarminConnect,
  WorkoutType,
  StepType,
  Step,
  TimeDuration,
  NoTarget,
  PowerZone,
  WorkoutBuilder,
} from "@flow-js/garmin-connect";

const TOKEN_DIR = join(
  process.env.HOME || process.env.USERPROFILE,
  ".garminconnect"
);
const TOKEN_FILE = join(TOKEN_DIR, "node_tokens.json");

// --- Plan parsing ---

function loadPlan(path) {
  if (!existsSync(path)) {
    console.error(`Training plan not found: ${path}`);
    process.exit(1);
  }
  return JSON.parse(readFileSync(path, "utf-8"));
}

function getZones(plan) {
  const zones = {};
  for (const z of plan.zones.bike.power.zones) {
    zones[z.zone] = [z.wattsLow, z.wattsHigh];
  }
  return zones;
}

function findWorkouts(plan, targetDate) {
  for (const week of plan.weeks) {
    for (const day of week.days) {
      if (day.date === targetDate) {
        return (day.workouts || []).filter((w) => w.sport === "bike");
      }
    }
  }
  return [];
}

// --- Workout text parser ---

function parseZone(text) {
  const m = text.match(/Z(\d)/);
  return m ? parseInt(m[1]) : null;
}

function parseWatts(text) {
  let m = text.match(/(\d+)\s*-\s*(\d+)\s*W/);
  if (m) return [parseInt(m[1]), parseInt(m[2])];
  m = text.match(/(\d+)\s*W/);
  if (m) {
    const w = parseInt(m[1]);
    return [w - 10, w + 10];
  }
  return null;
}

function parseDuration(text) {
  let m = text.match(/(\d+)\s*h\s*(\d+)/);
  if (m) return parseInt(m[1]) * 3600 + parseInt(m[2]) * 60;
  m = text.match(/(\d+\.?\d*)\s*h/);
  if (m) return Math.round(parseFloat(m[1]) * 3600);
  m = text.match(/(\d+)\s*min/);
  if (m) return parseInt(m[1]) * 60;
  m = text.match(/(\d+)\s*s/);
  if (m) return parseInt(m[1]);
  return null;
}

function resolvePower(text, zones) {
  const watts = parseWatts(text);
  if (watts) return watts;
  const zone = parseZone(text);
  if (zone && zones[zone]) return zones[zone];
  return null;
}

// --- Garmin step builders ---

function makeStep(stepType, durationSecs, powerRange, order = 1, desc = "") {
  const stepTypes = {
    warmup: StepType.WarmUp,
    interval: StepType.Run,
    recovery: StepType.Recovery,
    cooldown: StepType.Cooldown,
    rest: StepType.Rest,
  };
  const target = powerRange
    ? new PowerZone(powerRange[0], powerRange[1])
    : new NoTarget();
  return new Step(
    stepTypes[stepType] || StepType.Run,
    TimeDuration.fromSeconds(durationSecs),
    target,
    desc
  );
}

function makeRepeatGroup(iterations, subSteps, order = 1) {
  const wb = new WorkoutBuilder(WorkoutType.Cycling, "tmp");
  for (const s of subSteps) wb.addStep(s);
  const built = wb.build();
  const serializedSteps = built.workoutSegments[0].workoutSteps;
  serializedSteps.forEach((s, i) => {
    s.stepOrder = i + 1;
    s.stepId = i + 1;
  });
  return {
    type: "RepeatGroupDTO",
    stepId: null,
    stepOrder: order,
    stepType: { stepTypeId: 6, stepTypeKey: "repeat" },
    numberOfIterations: iterations,
    workoutSteps: serializedSteps,
    smartRepeat: false,
  };
}

// --- Main parser ---

function parseWorkoutSteps(humanReadable, zones, totalDurationMin) {
  const lines = humanReadable
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const steps = [];
  let order = 1;

  let warmupMatch = null;
  const mainLines = [];
  let cooldownMatch = null;
  const otherLines = [];

  for (const line of lines) {
    let wm = line.match(/^[Ww]arm[- ]?up:\s*(\d+\s*min)\s*(.*)/);
    let cm = line.match(/^[Cc]ool[- ]?down:\s*(\d+\s*min)\s*(.*)/);
    if (wm) {
      warmupMatch = wm;
    } else if (cm) {
      cooldownMatch = cm;
    } else if (/^(Main:|Finish:|Then:)/.test(line)) {
      mainLines.push(line);
    } else if (/^- Alternate/i.test(line)) {
      mainLines.push(line);
    } else if (/[Ii]nclude\s+\d+\s*x\s*\d+/.test(line)) {
      mainLines.push(line);
    } else if (/\d+\s*x\s*\d+\s*min.*(?:between|recover)/.test(line)) {
      mainLines.push(line);
    } else if (/^(?:First|Hours?\s*\d|Final|Last)/.test(line)) {
      mainLines.push(line);
    } else {
      otherLines.push(line);
    }
  }

  // Warmup
  if (warmupMatch) {
    const dur = parseDuration(warmupMatch[1]);
    const pwr = resolvePower(warmupMatch[0], zones);
    steps.push({ type: "step", step: makeStep("warmup", dur, pwr, order) });
    order++;
  } else if (mainLines.length > 0) {
    const hasDurationBlocks = mainLines.some((l) =>
      /^(?:First|Hours?\s*\d|Final|Last)/.test(l)
    );
    if (!hasDurationBlocks) {
      for (const line of otherLines) {
        const dm = line.match(/^(\d+\.?\d*\s*h\s*\d*|\d+\s*min)/);
        if (dm) {
          const dur = parseDuration(dm[1]);
          const pwr = resolvePower(line, zones);
          if (dur) {
            steps.push({
              type: "step",
              step: makeStep("warmup", dur, pwr, order),
            });
            order++;
            break;
          }
        }
      }
    }
  }

  // Parse main lines
  for (const line of mainLines) {
    // Pattern: N x Dmin ... with/,  Dmin ZN recovery/between/easy
    let rep = line.match(
      /(\d+)\s*x\s*(\d+)\s*min\b(.*?)(?:(?:,|with)\s*(\d+)\s*min\s+(Z\d)?\s*(?:recover|between|easy))/
    );
    if (rep) {
      const reps = parseInt(rep[1]);
      const intDur = parseInt(rep[2]) * 60;
      const intText = rep[3] || "";
      const recDur = parseInt(rep[4]) * 60;
      const recZoneText = rep[5] || "Z1";
      const intPwr = resolvePower(intText, zones);
      const recPwr = resolvePower(recZoneText, zones);
      steps.push({
        type: "repeat",
        group: makeRepeatGroup(
          reps,
          [
            makeStep("interval", intDur, intPwr, 1),
            makeStep("recovery", recDur, recPwr, 2),
          ],
          order
        ),
      });
      order++;
      continue;
    }

    // Pattern: N x Dmin (no recovery)
    let rep2 = line.match(/(\d+)\s*x\s*(\d+)\s*min\b(.*)/);
    if (rep2) {
      const reps = parseInt(rep2[1]);
      const intDur = parseInt(rep2[2]) * 60;
      const intPwr = resolvePower(rep2[3] || "", zones);
      steps.push({
        type: "repeat",
        group: makeRepeatGroup(
          reps,
          [makeStep("interval", intDur, intPwr, 1)],
          order
        ),
      });
      order++;
      continue;
    }

    // Pattern: N x Ds accelerations
    let acc = line.match(/(\d+)\s*x\s*(\d+)\s*s\b(.*)/);
    if (acc) {
      const reps = parseInt(acc[1]);
      const intDur = parseInt(acc[2]);
      const intText = acc[3] || "";
      const intPwr = resolvePower(intText, zones);
      const recMatch = intText.match(
        /(?:with\s+)?(\d+)\s*min\s+(?:easy|between|recover)/
      );
      const recDur = recMatch ? parseInt(recMatch[1]) * 60 : 180;
      steps.push({
        type: "repeat",
        group: makeRepeatGroup(
          reps,
          [
            makeStep("interval", intDur, intPwr, 1),
            makeStep("recovery", recDur, zones[1], 2),
          ],
          order
        ),
      });
      order++;
      continue;
    }

    // Pattern: Finish: 1 x Dmin ...
    let fin = line.match(/[Ff]inish:\s*\d+\s*x\s*(\d+)\s*min\b(.*)/);
    if (fin) {
      const dur = parseInt(fin[1]) * 60;
      const pwr = resolvePower(fin[2] || "", zones);
      steps.push({
        type: "step",
        step: makeStep("interval", dur, pwr, order),
      });
      order++;
      continue;
    }

    // Pattern: Alternate Dmin ZN with Dmin ZN
    let alt = line.match(
      /[Aa]lternate\s+(\d+)\s*min\s+(Z\d)\s.*?with\s+(\d+)\s*min\s+(Z\d)/
    );
    if (alt) {
      const d1 = parseInt(alt[1]) * 60;
      const z1 = parseZone(alt[2]);
      const d2 = parseInt(alt[3]) * 60;
      const z2 = parseZone(alt[4]);
      let used = 0;
      for (const s of steps) {
        if (s.type === "step") used += s.step.duration?.seconds || 0;
      }
      let remaining = totalDurationMin * 60 - used;
      if (cooldownMatch) remaining -= parseDuration(cooldownMatch[1]) || 0;
      const pairDur = d1 + d2;
      const reps =
        pairDur > 0 ? Math.max(1, Math.floor(remaining / pairDur)) : 1;
      steps.push({
        type: "repeat",
        group: makeRepeatGroup(
          reps,
          [
            makeStep("interval", d1, zones[z1], 1),
            makeStep("recovery", d2, zones[z2], 2),
          ],
          order
        ),
      });
      order++;
      continue;
    }

    // Pattern: "First 2h: Z2" / "Final hour: Z2" duration blocks
    let block = line.match(
      /^(?:First|Hours?\s*\d*-?\d*|Final|Last)\s*(\d+\.?\d*\s*h(?:ours?)?|\d+\s*min|hours?)\s*:?\s*(.*)/
    );
    if (block) {
      let durText = block[1].trim();
      let dur;
      if (/^hours?$/i.test(durText)) {
        dur = 3600;
      } else {
        dur = parseDuration(durText.replace(/hours?/, "h"));
      }
      const pwr = resolvePower(block[2] || line, zones);
      if (dur) {
        const sType = steps.length === 0 ? "warmup" : "interval";
        steps.push({
          type: "step",
          step: makeStep(sType, dur, pwr, order),
        });
        order++;
        continue;
      }
    }
  }

  // Cooldown
  if (cooldownMatch) {
    const dur = parseDuration(cooldownMatch[1]);
    const pwr = resolvePower(cooldownMatch[0], zones);
    steps.push({
      type: "step",
      step: makeStep("cooldown", dur, pwr, order),
    });
    order++;
  }

  // Fallback: no structured steps — single interval from total duration
  if (steps.length === 0) {
    for (const line of [...otherLines, ...lines]) {
      const dm = line.match(/^(\d+\.?\d*\s*h\s*\d*|\d+\s*min)/);
      if (dm) {
        const dur = parseDuration(dm[1]);
        const pwr = resolvePower(line, zones);
        if (dur) {
          steps.push({
            type: "step",
            step: makeStep("warmup", Math.min(dur, 600), zones[1], 1),
          });
          if (dur > 600) {
            steps.push({
              type: "step",
              step: makeStep("interval", dur - 600, pwr, 2),
            });
          }
          break;
        }
      }
    }
  }

  // Still nothing
  if (steps.length === 0) {
    steps.push({
      type: "step",
      step: makeStep("interval", totalDurationMin * 60, null, 1),
    });
  }

  return steps;
}

// --- Build Garmin workout payload ---

function buildWorkoutPayload(workout, zones) {
  const parsedSteps = parseWorkoutSteps(
    workout.humanReadable || "",
    zones,
    workout.durationMinutes || 60
  );

  const wb = new WorkoutBuilder(WorkoutType.Cycling, workout.name);
  const regularSteps = parsedSteps.filter((s) => s.type === "step");
  for (const s of regularSteps) wb.addStep(s.step);
  const payload = wb.build();
  payload.description = workout.description || "";

  // Rebuild workoutSteps with repeat groups in correct order
  const allSteps = [];
  let stepOrder = 1;

  for (const s of parsedSteps) {
    if (s.type === "step") {
      const tw = new WorkoutBuilder(WorkoutType.Cycling, "t");
      tw.addStep(s.step);
      const built = tw.build().workoutSegments[0].workoutSteps[0];
      built.stepOrder = stepOrder;
      built.stepId = stepOrder;
      allSteps.push(built);
    } else {
      s.group.stepOrder = stepOrder;
      allSteps.push(s.group);
    }
    stepOrder++;
  }

  payload.workoutSegments[0].workoutSteps = allSteps;
  return payload;
}

// --- Garmin Connect client ---

async function prompt(question) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

async function getClient() {
  mkdirSync(TOKEN_DIR, { recursive: true });

  const email = process.env.GARMIN_EMAIL || (await prompt("Garmin email: "));
  const password =
    process.env.GARMIN_PASSWORD || (await prompt("Garmin password: "));

  const gc = new GarminConnect({ username: email, password: password });

  // Try loading saved tokens first
  if (existsSync(TOKEN_FILE)) {
    try {
      gc.loadTokenByFile(TOKEN_FILE);
      await gc.getUserProfile();
      console.log("  Authenticated with saved tokens.");
      return gc;
    } catch (e) {
      console.log(
        `  Saved tokens expired (${e.message}), re-authenticating...`
      );
    }
  }

  await gc.login(email, password);
  gc.exportTokenToFile(TOKEN_FILE);
  console.log("  Logged in and tokens saved.");
  return gc;
}

async function pushWorkout(gc, payload, scheduleDate) {
  const result = await gc.createWorkout(payload);
  const workoutId = result.workoutId;
  console.log(`  Created workout: ${result.workoutName} (id: ${workoutId})`);

  if (scheduleDate && workoutId) {
    await gc.scheduleWorkout({ workoutId: String(workoutId) }, scheduleDate);
    console.log(`  Scheduled for: ${scheduleDate}`);
  }
  return result;
}

// --- HTTP server ---

function runServer(planPath, port = 9876) {
  const plan = loadPlan(planPath);
  const zones = getZones(plan);
  let gcClient = null;

  console.log("Authenticating with Garmin Connect...");
  getClient().then((client) => {
    gcClient = client;
    console.log(`Server running on http://localhost:${port}`);
    console.log(`POST /push with {"date": "YYYY-MM-DD"} to push a workout`);
  });

  const server = createServer(async (req, res) => {
    const headers = {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return;
    }

    const sendJson = (code, data) => {
      res.writeHead(code, headers);
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && req.url === "/status") {
      sendJson(200, { status: "ok", authenticated: !!gcClient });
      return;
    }

    if (req.method === "POST" && req.url === "/push") {
      if (!gcClient) {
        sendJson(503, { error: "Not yet authenticated" });
        return;
      }
      try {
        const body = await new Promise((resolve) => {
          let data = "";
          req.on("data", (chunk) => (data += chunk));
          req.on("end", () => resolve(data ? JSON.parse(data) : {}));
        });
        const target = body.date || new Date().toISOString().slice(0, 10);
        const workouts = findWorkouts(plan, target);
        if (!workouts.length) {
          sendJson(404, { error: `No bike workout for ${target}` });
          return;
        }
        const results = [];
        for (const wo of workouts) {
          const payload = buildWorkoutPayload(wo, zones);
          const result = await pushWorkout(gcClient, payload, target);
          results.push({ name: wo.name, workoutId: result.workoutId });
        }
        sendJson(200, { pushed: results });
      } catch (e) {
        sendJson(500, { error: e.message });
      }
      return;
    }

    sendJson(404, { error: "not found" });
  });

  server.listen(port, "127.0.0.1");
}

// --- CLI ---

function printUsage() {
  console.log(`Usage: node garmin_push.mjs <plan.json> [date] [options]

Arguments:
  plan.json              Path to Claude Coach training plan JSON
  date                   Target date (YYYY-MM-DD), default: today

Options:
  --dry-run              Preview workout payload without pushing
  --serve                Start HTTP server for HTML viewer integration
  --port <number>        Server port (default: 9876)

Environment variables:
  GARMIN_EMAIL           Garmin Connect email
  GARMIN_PASSWORD        Garmin Connect password

Examples:
  node garmin_push.mjs my-plan.json
  node garmin_push.mjs my-plan.json 2026-04-09
  node garmin_push.mjs my-plan.json --dry-run
  node garmin_push.mjs my-plan.json --serve`);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const serve = args.includes("--serve");
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? parseInt(args[portIdx + 1]) : 9876;

  const positional = args.filter(
    (a) => !a.startsWith("--") && (portIdx < 0 || a !== args[portIdx + 1])
  );
  const planPath = positional[0];
  const dateArg = positional[1];
  const targetDate = dateArg || new Date().toISOString().slice(0, 10);

  if (!planPath) {
    printUsage();
    process.exit(1);
  }

  if (serve) {
    runServer(planPath, port);
    return;
  }

  const plan = loadPlan(planPath);
  const zones = getZones(plan);
  const workouts = findWorkouts(plan, targetDate);

  if (!workouts.length) {
    console.log(`No bike workout scheduled for ${targetDate}`);
    for (const week of plan.weeks) {
      for (const day of week.days) {
        if (day.date === targetDate) {
          for (const wo of day.workouts || []) {
            console.log(`  Found: ${wo.name} (${wo.sport})`);
          }
        }
      }
    }
    process.exit(0);
  }

  for (const wo of workouts) {
    console.log(`\n${"=".repeat(60)}`);
    console.log(`Workout: ${wo.name}`);
    console.log(`Date:    ${targetDate}`);
    console.log(`Sport:   ${wo.sport} / ${wo.type || "?"}`);
    console.log(`Duration: ${wo.durationMinutes || "?"} min`);
    console.log(`Zone:    ${wo.primaryZone || "?"}`);
    console.log(`${"=".repeat(60)}`);

    const payload = buildWorkoutPayload(wo, zones);

    if (dryRun) {
      console.log("\n[DRY RUN] Workout payload:");
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log("\nPushing to Garmin Connect...");
      const gc = await getClient();
      await pushWorkout(gc, payload, targetDate);
      console.log("Done!");
    }
  }
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
