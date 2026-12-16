import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const BASE = "http://localhost:4000/api/v1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, url, body, token) {
  const res = await fetch(BASE + url, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
}
const walk = (d) => readdirSync(d).flatMap((f) => {
  const p = path.join(d, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});

const files = walk("src").filter((f) => f.endsWith(".ts"));
const { token } = await api("POST", "/auth/register",
  { email: `bench-${Date.now()}@test.com`, password: "password123", name: "Bench" });
const org = await api("POST", "/organizations", { name: "BenchOrg" }, token);
const proj = await api("POST", `/organizations/${org.id}/projects`, { name: "EngiLens src" }, token);

const t0 = performance.now();
for (const f of files) {
  await api("POST", `/projects/${proj.id}/documents`,
    { name: f.split(path.sep).join("/"), type: "code", content: readFileSync(f, "utf8") }, token);
}
let docs;
while (true) {
  const r = await api("GET", `/projects/${proj.id}/documents`, null, token);
  docs = Array.isArray(r) ? r : r.documents;
  if (!docs.some((d) => d.status === "PENDING" || d.status === "PROCESSING")) break;
  await sleep(50);
}
const secs = (performance.now() - t0) / 1000;
const failed = docs.filter((d) => d.status === "FAILED").length;
console.log(`files=${files.length} failed=${failed} time=${secs.toFixed(2)}s throughput=${(files.length / secs).toFixed(1)} files/s`);
console.log(`projectId=${proj.id}`);