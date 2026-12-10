#!/usr/bin/env node
// Coach de Hierro: lee tu historial de la app y crea rutinas nuevas por la API de PocketBase.
//
//   node tools/coach.mjs export                 → escribe coach/resumen.md, coach/historial/AAAA-MM.md y coach/datos.json
//   node tools/coach.mjs apply plan.json        → muestra qué haría (no cambia nada)
//   node tools/coach.mjs apply plan.json --si   → crea las rutinas en la app
//   node tools/coach.mjs limpiar [--si]         → borra las rutinas archivadas "Nombre (mes AAAA)"; antes las respalda en coach/respaldos/
//
// Credenciales en coach/coach.env (no se sube a git):
//   HIERRO_URL=https://gym.murcia-dev.com
//   HIERRO_EMAIL=...
//   HIERRO_PASSWORD=...
//
// Formato de plan.json:
// {
//   "mes": "2027-01",                 // etiqueta para archivar las rutinas actuales
//   "archivar": true,                 // renombra las rutinas actuales a "Nombre (dic 2026)"
//   "etiqueta_archivo": "nov 2026",   // opcional: otra etiqueta en vez del mes anterior
//   "rutinas": [
//     { "name": "Pierna A", "notes": "...",
//       "items": [ { "exercise": "Sentadilla (barra)", "sets": 4, "reps": "6-8", "rest": 150 },
//                  { "exercise": "Ejercicio nuevo", "muscle": "piernas", "equipment": "máquina", "sets": 3, "reps": "10-12" } ] }
//   ]
// }

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "coach");
const ENV = path.join(OUT, "coach.env");
const MONTHS = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const ARCHIVED = /\((ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic) \d{4}\)$/;
const MUSCLES = ["pecho", "espalda", "piernas", "gluteos", "hombros", "biceps", "triceps", "core", "cardio", "otro"];

const e1rm = (w, r) => (!w || !r ? 0 : r === 1 ? w : w * (1 + r / 30)); // misma fórmula que la app
const r1 = (n) => Math.round(n * 10) / 10;
const parseDate = (s) => new Date(String(s).replace(" ", "T"));
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
const monthLabel = (k) => { const [y, m] = k.split("-"); return `${MONTHS[+m - 1]} ${y}`; };
const dayLabel = (d) => d.toLocaleDateString("es", { weekday: "short", day: "numeric", month: "short" });
const norm = (s) => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const die = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };

// ------------------------------ API ------------------------------
function loadEnv() {
  if (!fs.existsSync(ENV)) die(`Falta ${path.relative(ROOT, ENV)}. Créalo con HIERRO_URL, HIERRO_EMAIL y HIERRO_PASSWORD.`);
  process.loadEnvFile(ENV);
  const { HIERRO_URL = "https://gym.murcia-dev.com", HIERRO_EMAIL, HIERRO_PASSWORD } = process.env;
  if (!HIERRO_EMAIL || !HIERRO_PASSWORD) die("Faltan HIERRO_EMAIL o HIERRO_PASSWORD en coach.env");
  return { url: HIERRO_URL.replace(/\/$/, ""), email: HIERRO_EMAIL, password: HIERRO_PASSWORD };
}

async function connect() {
  const cfg = loadEnv();
  const call = async (method, p, body, token) => {
    const res = await fetch(cfg.url + p, {
      method,
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) die(`${method} ${p} → ${res.status} ${data.message || ""} ${JSON.stringify(data.data || {})}`);
    return data;
  };
  const auth = await call("POST", "/api/collections/users/auth-with-password", { identity: cfg.email, password: cfg.password });
  const api = (method, p, body) => call(method, p, body, auth.token);
  api.user = auth.record;
  api.list = async (col, params = "") => {
    const items = [];
    for (let page = 1; ; page++) {
      const r = await api("GET", `/api/collections/${col}/records?perPage=500&page=${page}${params}`);
      items.push(...r.items);
      if (page >= r.totalPages) return items;
    }
  };
  return api;
}

// ------------------------------ export ------------------------------
async function cmdExport() {
  const api = await connect();
  const u = api.user.unit || "kg";
  const [exercises, routines, workouts] = await Promise.all([
    api.list("exercises", "&fields=id,name,muscle,equipment,user"),
    api.list("routines", "&sort=name"),
    api.list("workouts", "&sort=started"),
  ]);
  const exById = new Map(exercises.map((e) => [e.id, e]));
  const exName = (id, fallback) => exById.get(id)?.name || fallback || "(ejercicio borrado)";
  const muscleOf = (id) => exById.get(id)?.muscle || "otro";

  fs.mkdirSync(path.join(OUT, "historial"), { recursive: true });
  fs.writeFileSync(path.join(OUT, "datos.json"), JSON.stringify({ exportado: new Date().toISOString(), unidad: u, routines, workouts, exercises: exercises.filter((e) => e.user) }, null, 2));

  // Sesiones por ejercicio: [{date, month, top:{w,r}, best1, volume, sets}]
  const perEx = new Map();
  const byMonth = new Map();
  for (const w of workouts) {
    const d = parseDate(w.started);
    const mk = monthKey(d);
    if (!byMonth.has(mk)) byMonth.set(mk, []);
    byMonth.get(mk).push(w);
    for (const e of w.data || []) {
      const sets = (e.sets || []).filter((s) => s.r > 0);
      if (!sets.length) continue;
      let top = sets[0];
      for (const s of sets) if (e1rm(s.w, s.r) > e1rm(top.w, top.r)) top = s;
      const key = e.exercise;
      if (!perEx.has(key)) perEx.set(key, { name: exName(e.exercise, e.name), muscle: muscleOf(e.exercise), sessions: [] });
      const best1 = e1rm(top.w, top.r);
      // peso corporal (0 kg): se mide por repeticiones máximas
      perEx.get(key).sessions.push({ date: d, month: mk, top, best1: best1 || Math.max(...sets.map((x) => x.r)), bw: !best1, volume: sets.reduce((n, s) => n + s.w * s.r, 0), sets: sets.length });
    }
  }

  const fmtSets = (sets) => {
    // agrupa series iguales: 60×8 ×3, 62.5×6 @8
    const parts = [];
    for (const s of sets || []) {
      const txt = `${r1(s.w)}×${s.r}${s.rpe ? ` @${s.rpe}` : ""}${s.pr ? " 🏆" : ""}`;
      const last = parts.at(-1);
      if (last && last.txt === txt) last.n++; else parts.push({ txt, n: 1 });
    }
    return parts.map((p) => (p.n > 1 ? `${p.txt} (x${p.n})` : p.txt)).join(", ");
  };
  const routineMd = (r) => [
    `### ${r.name}`,
    ...(r.notes ? [`_${r.notes}_`, ""] : []),
    ...(r.items || []).map((i) => `- ${exName(i.exercise)}: ${i.sets}×${i.reps || "?"}${i.rest ? `, descanso ${i.rest}s` : ""}`),
    "",
  ];

  // --- un archivo por mes ---
  const months = [...byMonth.keys()].sort();
  for (const mk of months) {
    const ws = byMonth.get(mk);
    const setsByMuscle = {};
    let vol = 0;
    for (const w of ws) {
      vol += w.volume || 0;
      for (const e of w.data || []) setsByMuscle[muscleOf(e.exercise)] = (setsByMuscle[muscleOf(e.exercise)] || 0) + (e.sets || []).length;
    }
    const usedRoutines = [...new Set(ws.map((w) => w.name || "Libre"))];
    const lines = [
      `# Historial ${monthLabel(mk)}`,
      "",
      `- Entrenos: **${ws.length}** (${usedRoutines.join(", ")})`,
      `- Volumen total: ${Math.round(vol).toLocaleString("es")} ${u}`,
      `- Series por músculo: ${Object.entries(setsByMuscle).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m} ${n}`).join(" · ")}`,
      "",
      "## Entrenos",
      "",
    ];
    for (const w of ws) {
      const d = parseDate(w.started);
      const mins = w.ended ? Math.round((parseDate(w.ended) - d) / 60000) : null;
      lines.push(`### ${dayLabel(d)}: ${w.name || "Entreno libre"}${mins ? ` (${mins} min)` : ""}`);
      if (w.notes) lines.push(`_${w.notes}_`);
      for (const e of w.data || []) lines.push(`- ${exName(e.exercise, e.name)}: ${fmtSets(e.sets)}${e.target ? ` (objetivo ${e.target})` : ""}`);
      lines.push("");
    }
    fs.writeFileSync(path.join(OUT, "historial", `${mk}.md`), lines.join("\n"));
  }

  // --- resumen general ---
  const now = new Date();
  const weeksAgo = (n) => new Date(now - n * 7 * 864e5);
  const recent = workouts.filter((w) => parseDate(w.started) >= weeksAgo(4));
  const weekly = [];
  for (let i = 7; i >= 0; i--) {
    const from = weeksAgo(i + 1), to = weeksAgo(i);
    const ws = workouts.filter((w) => { const d = parseDate(w.started); return d >= from && d < to; });
    weekly.push(`| ${dayLabel(from)} | ${ws.length} | ${Math.round(ws.reduce((n, w) => n + (w.volume || 0), 0)).toLocaleString("es")} |`);
  }
  const recentSets = {};
  for (const w of recent) for (const e of w.data || []) recentSets[muscleOf(e.exercise)] = (recentSets[muscleOf(e.exercise)] || 0) + (e.sets || []).length;

  const exRows = [...perEx.values()].sort((a, b) => MUSCLES.indexOf(a.muscle) - MUSCLES.indexOf(b.muscle) || b.sessions.length - a.sessions.length);
  const progLines = [];
  const stalled = [];
  for (const x of exRows) {
    const s = x.sessions;
    const last = s.at(-1);
    const bestEver = Math.max(...s.map((z) => z.best1));
    const perMonth = {};
    for (const z of s) perMonth[z.month] = Math.max(perMonth[z.month] || 0, z.best1);
    const trend = Object.entries(perMonth).map(([m, v]) => `${monthLabel(m).split(" ")[0]} ${r1(v)}`).join(" → ");
    const daysAgo = Math.round((now - last.date) / 864e5);
    const bw = s.every((z) => z.bw);
    const lastTxt = bw ? `peso corporal × ${last.best1}` : `${r1(last.top.w)}×${last.top.r}`;
    progLines.push(`| ${x.name} | ${x.muscle} | ${s.length} | ${lastTxt} (hace ${daysAgo} d) | ${r1(bestEver)}${bw ? " reps" : ""} | ${trend}${bw ? " reps" : ""} |`);
    // estancado: 4+ sesiones y las últimas 3 no superan el mejor de antes
    if (s.length >= 4) {
      const prevBest = Math.max(...s.slice(0, -3).map((z) => z.best1));
      if (Math.max(...s.slice(-3).map((z) => z.best1)) <= prevBest) stalled.push(`${x.name} (mejor ${r1(prevBest)}, últimas 3: ${s.slice(-3).map((z) => r1(z.best1)).join(", ")})`);
    }
  }

  const first = workouts[0] ? parseDate(workouts[0].started) : null;
  const resumen = [
    `# Resumen de entrenamiento: ${api.user.name || api.user.email}`,
    "",
    `Exportado: ${now.toLocaleString("es")} · Unidad: ${u} · 1RM estimado con Epley (peso × (1 + reps/30))`,
    "",
    `- Entrenos totales: **${workouts.length}**${first ? ` desde ${dayLabel(first)} ${first.getFullYear()}` : ""}`,
    `- Últimas 4 semanas: **${recent.length}** entrenos (${r1(recent.length / 4)} por semana)`,
    `- Series por músculo en las últimas 4 semanas: ${Object.entries(recentSets).sort((a, b) => b[1] - a[1]).map(([m, n]) => `${m} ${n} (${r1(n / 4)}/sem)`).join(" · ") || "sin datos"}`,
    "",
    "## Rutinas actuales en la app",
    "",
    ...(routines.length ? routines.flatMap(routineMd) : ["(ninguna)", ""]),
    "## Frecuencia, últimas 8 semanas",
    "",
    `| Semana desde | Entrenos | Volumen (${u}) |`,
    "|---|---|---|",
    ...weekly,
    "",
    "## Progreso por ejercicio",
    "",
    `Mejor serie de la última sesión, mejor 1RM estimado de siempre y mejor 1RM estimado de cada mes (${u}). En ejercicios de peso corporal se usan las repeticiones máximas.`,
    "",
    "| Ejercicio | Músculo | Sesiones | Última | Mejor 1RM | Por mes |",
    "|---|---|---|---|---|---|",
    ...progLines,
    "",
    "## Posibles estancamientos",
    "",
    ...(stalled.length ? stalled.map((s) => `- ${s}`) : ["(ninguno detectado)"]),
    "",
    "## Archivos por mes",
    "",
    ...months.map((m) => `- [${monthLabel(m)}](historial/${m}.md): ${byMonth.get(m).length} entrenos`),
    "",
  ];
  fs.writeFileSync(path.join(OUT, "resumen.md"), resumen.join("\n"));

  console.log(`✓ ${workouts.length} entrenos, ${routines.length} rutinas, ${perEx.size} ejercicios distintos`);
  console.log(`  ${path.relative(ROOT, path.join(OUT, "resumen.md"))}`);
  console.log(`  ${months.length} archivos en ${path.relative(ROOT, path.join(OUT, "historial"))}/`);
  console.log(`  ${path.relative(ROOT, path.join(OUT, "datos.json"))} (respaldo crudo)`);
}

// ------------------------------ apply ------------------------------
async function cmdApply(file, really) {
  if (!file) die("Uso: node tools/coach.mjs apply plan.json [--si]");
  const plan = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(plan.rutinas) || !plan.rutinas.length) die("El plan no tiene rutinas");
  const api = await connect();
  const uid = api.user.id;
  const [exercises, routines] = await Promise.all([api.list("exercises", "&fields=id,name,muscle,user"), api.list("routines")]);
  const byName = new Map();
  for (const e of exercises) if (!byName.has(norm(e.name)) || e.user) byName.set(norm(e.name), e); // los propios ganan

  // 1. revisar ejercicios
  const toCreate = new Map();
  const errors = [];
  for (const r of plan.rutinas) for (const it of r.items || []) {
    if (byName.has(norm(it.exercise)) || toCreate.has(norm(it.exercise))) continue;
    if (!MUSCLES.includes(it.muscle)) errors.push(`"${it.exercise}" no existe en la app; agrega "muscle" (${MUSCLES.join(", ")}) para crearlo`);
    else toCreate.set(norm(it.exercise), it);
  }
  if (errors.length) die(`Ejercicios sin resolver:\n  ${errors.join("\n  ")}`);

  // 2. archivar las actuales: se renombran con el mes anterior al del plan
  const prevLabel = plan.etiqueta_archivo || (() => {
    const [y, m] = (plan.mes || monthKey(new Date())).split("-").map(Number);
    const d = new Date(y, m - 2, 1);
    return monthLabel(monthKey(d));
  })();
  const isArchived = (n) => ARCHIVED.test(n);
  const toArchive = plan.archivar ? routines.filter((r) => !isArchived(r.name)) : [];

  console.log(really ? "Aplicando plan…" : "Vista previa (nada cambia hasta usar --si):");
  for (const it of toCreate.values()) console.log(`  + ejercicio propio: ${it.exercise} (${it.muscle})`);
  for (const r of toArchive) console.log(`  ~ archivar: "${r.name}" → "${r.name} (${prevLabel})"`);
  for (const r of plan.rutinas) {
    console.log(`  + rutina: ${r.name}`);
    for (const it of r.items) console.log(`      ${it.exercise}: ${it.sets}×${it.reps}${it.rest ? `, ${it.rest}s` : ""}`);
  }
  if (!really) return;

  for (const [k, it] of toCreate) {
    const rec = await api("POST", "/api/collections/exercises/records", { name: it.exercise, muscle: it.muscle, equipment: it.equipment || "", user: uid });
    byName.set(k, rec);
  }
  for (const r of toArchive) await api("PATCH", `/api/collections/routines/records/${r.id}`, { name: `${r.name} (${prevLabel})`.slice(0, 80) });
  for (const r of plan.rutinas) {
    await api("POST", "/api/collections/routines/records", {
      user: uid,
      name: r.name,
      notes: r.notes || "",
      items: r.items.map((it) => ({ exercise: byName.get(norm(it.exercise)).id, sets: Math.max(1, it.sets || 3), reps: String(it.reps || "8-12"), rest: it.rest || api.user.rest_seconds || 90 })),
    });
  }
  console.log(`✓ ${plan.rutinas.length} rutinas creadas, ${toArchive.length} archivadas, ${toCreate.size} ejercicios nuevos`);
}

// ------------------------------ limpiar ------------------------------
async function cmdLimpiar(really) {
  const api = await connect();
  const old = (await api.list("routines")).filter((r) => ARCHIVED.test(r.name));
  if (!old.length) return console.log("No hay rutinas archivadas.");
  console.log(really ? "Borrando:" : "Vista previa (nada cambia hasta usar --si):");
  for (const r of old) console.log(`  - ${r.name}`);
  if (!really) return;
  const dir = path.join(OUT, "respaldos");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rutinas-borradas-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}.json`);
  fs.writeFileSync(file, JSON.stringify(old, null, 2));
  console.log(`  respaldo: ${path.relative(ROOT, file)}`);
  for (const r of old) await api("DELETE", `/api/collections/routines/records/${r.id}`);
  console.log(`✓ ${old.length} rutinas borradas`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === "export") await cmdExport();
else if (cmd === "apply") await cmdApply(args.find((a) => !a.startsWith("--")), args.includes("--si"));
else if (cmd === "limpiar") await cmdLimpiar(args.includes("--si"));
else console.log("Uso:\n  node tools/coach.mjs export\n  node tools/coach.mjs apply plan.json [--si]\n  node tools/coach.mjs limpiar [--si]");
