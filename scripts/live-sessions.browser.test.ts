import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { createProjectStaticAssetService } from "../src/server/static-assets";

const playwrightModule = process.env.PLAYWRIGHT_MODULE;
const browserTest = playwrightModule ? test : test.skip;

browserTest("Home reconciles lifecycle events and recovers missed closes without replacing rows", async () => {
  const assets = createProjectStaticAssetService(resolve(import.meta.dir, ".."));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/") return new Response(fixture, { headers: { "Content-Type": "text/html" } });
      return assets.resolveUiAsset(path) ?? await assets.serveVendorModule(path)
        ?? assets.servePublicAsset(path) ?? new Response("Missing", { status: 404 });
    },
  });
  const { chromium } = await import(playwrightModule!);
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE,
  });
  try {
    for (const width of [1000, 420]) {
      const page = await browser.newPage({ viewport: { width, height: 700 } });
      const errors: string[] = [];
      page.on("pageerror", (error: Error) => errors.push(error.message));
      await page.goto(server.url.href);
      await page.waitForFunction(() => document.querySelector("[data-session-id=a]"), null, { timeout: 3000 });
      const result = await page.evaluate(() => (window as any).verify());
      expect(errors).toEqual([]);
      expect(result).toEqual({ unchanged: true, focused: true, scroll: 25, filter: true, requests: 6, edited: "renamed" });
      await page.close();
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 45000);

const fixture = `<!doctype html><style>
.session-table-wrapper,.session-card-list { height: 110px; overflow: auto }
tr,article { height: 150px }
</style><body><script type="module">
import Alpine from "/vendor/alpinejs/module.esm.js";
import { initSessionsStore } from "/sessions/store.js";
import { createAppRenderer } from "/core/app-renderer.js";
import { createLiveAgentsSection } from "/home/live-agents.js";
import { bindSessionSubscription } from "/sessions/subscriber.js";
let source, edited, fail = false, requests = 0;
window.EventSource = class {
  constructor() { source = this; queueMicrotask(() => this.onopen()); }
  close() {}
  emit(type, sessionId, status, name) { this.onmessage({ data: JSON.stringify({ type, sessionId, status, name }) }); }
};
const auto = innerWidth > 720;
const session = id => ({ origin:auto ? {type:"cli"} : null, id, name:id, status:"running", agentRuntimeStatus:"stable", agent:"codex", npub:"owner" });
let sessions = ["a","b","c"].map(session);
window.fetch = async url => {
  if (url.startsWith("/api/sessions/")) return Response.json(sessions.find(s=>url.endsWith("/"+s.id)));
  requests++;
  if (fail) { fail=false; return new Response(null,{status:503}); }
  return Response.json({ sessions, filters:{ active:"owner", npubs:[{value:"owner"}] } });
};
const renderer = createAppRenderer({ getCurrentRoute: () => "home" });
initSessionsStore({ syncOnInit:false, getIdentity:()=>({}), onItemsChanged:renderer.handleSessionsStoreItemsChanged });
const store = Alpine.store("sessions");
store.filters.initialized = true;
store.filters.npub = "owner";
document.body.append(createLiveAgentsSection({
  state:{identity:{isAdmin:true}}, sessionsStore:()=>store, isSessionActive:s=>["starting","running"].includes(s.status),
  getSessionDisplayName:s=>s.name, isSessionActionPending:()=>false, getSessionPendingAction:()=>null,
  buildSessionFilterOptions:()=>[{value:"owner",label:"Owner"}], sessionGroup:auto ? "auto" : "my",
  promptRenameSession:s=>{ edited = s.name; },
  sessionSort:{key:"started",direction:"asc"},
}));
const identity = {authenticated:false};
bindSessionSubscription(()=>identity,()=>store,()=>store.sync(),()=>{});
identity.authenticated = true;
window.dispatchEvent(new Event("wingman:identity-ui-state"));
const row = id => document.querySelector("[data-session-id="+id+"]");
const wait = async (condition, name) => {
  for (let i=0;i<600;i++) {
    if (condition()) return;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw Error(name+" "+requests+" "+JSON.stringify(store.items)+" "+document.body.innerText);
};
window.verify = async () => {
  const freshness = document.querySelector("[data-testid=session-freshness]");
  await wait(()=>!freshness.textContent,"connect");
  const a = row("a"), b = row("b"), button = a.querySelector("button"), filter = document.querySelector("select");
  button.focus();
  const scroller = document.querySelector(".session-table-wrapper,.session-card-list");
  scroller.scrollTop = 25;
  for(let i=0;i<20;i++) source.emit("session-updated","a","running");
  await wait(()=>a.textContent.includes("Active"),"active");
  source.emit("session-updated","a","stable");
  await wait(()=>a.querySelector(".session-status").title==="Waiting for input." && a.textContent.includes("Idle"),"idle");
  Object.assign(sessions[0],{name:"renamed",runningModel:"fixture-model",lastUpdatedAt:"2026-12-11T09:45:00Z"});
  source.emit("session-updated","a","stable","renamed");
  await wait(()=>a.textContent.includes("fixture-model") && a.textContent.includes("2026"),"metadata");
  a.querySelector(".session-name-edit,.session-card-edit").click();
  sessions.push(session("d"));
  source.emit("session-started","d");
  await wait(()=>row("d"),"start");
  const unchanged = row("a")===a && row("b")===b;
  source.emit("session-stopped","d","running");
  await wait(()=>!row("d"),"stop");
  source.emit("session-deleted","d");
  sessions = [sessions[0],session("b"),session("c"),session("missing")];
  source.emit("session-updated","missing","stable");
  await wait(()=>row("missing"),"missed start");
  const retired = source;
  source.onerror();
  await wait(()=>freshness.textContent,"stale");
  sessions = [session("a"),session("c"),{...session("d"),status:"error",agentRuntimeStatus:"running"}];
  fail = true;
  window.dispatchEvent(new Event("online"));
  await wait(()=>!row("b") && !row("d") && !freshness.textContent,"reconnect");
  retired.emit("session-stopped","a");
  sessions = [session("a"),session("e")];
  document.dispatchEvent(new Event("visibilitychange"));
  await wait(()=>!row("c") && row("e") && !freshness.textContent,"wake");
  return { unchanged:unchanged && row("a")===a, focused:button===document.activeElement, scroll:scroller.scrollTop,
    filter:filter===document.querySelector("select") && filter.value==="owner", requests, edited };
};
</script>`;
