const [,, projectId, token] = process.argv;
const url = `http://localhost:4000/api/v1/projects/${projectId}/chat`;
const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

async function ask(question) {
  const t = performance.now();
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ question }) });
  await res.json();
  if (res.status !== 200) throw new Error("status " + res.status);
  return performance.now() - t;
}
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]; };
const report = (name, a) =>
  console.log(`${name}: n=${a.length}  p50=${pct(a, 50).toFixed(1)}ms  p95=${pct(a, 95).toFixed(1)}ms  mean=${(a.reduce((x, y) => x + y, 0) / a.length).toFixed(1)}ms`);

await ask("warmup question about authentication");   // warm connections

const miss = [];
for (let i = 0; i < 40; i++) miss.push(await ask(`Where is JWT authentication implemented? variant ${Date.now()}-${i}`));

const q = "How are access tokens generated?";
await ask(q);                                         // prime the cache
const hit = [];
for (let i = 0; i < 40; i++) hit.push(await ask(q));

report("cache MISS", miss);
report("cache HIT ", hit);
