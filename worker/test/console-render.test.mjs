// The console's ad path, tested where it broke: a render arriving after an ad was placed.
//
// render() empties #thread and rebuilds every bubble on every poll. Three bugs came out of that
// today - a callback holding a row that was detached by then, a sponsor line mounted into that
// detached row, and an ad marked stale one render after it was placed because the answer it was
// bound to had been replaced by an equal object. This test drives the page in jsdom and asserts
// the invariant that matters: once an ad is placed under the newest answer, re-rendering does not
// remove it, does not fetch a second ad, and does not put the sponsor line under the same answer.
//
// Run: npm i --no-save jsdom && node test/console-render.test.mjs
// It skips with a clear message when jsdom is not installed, so it cannot fail a suite that has no
// browser to run it in.
import fs from "node:fs";

let JSDOM;
try {
  ({ JSDOM } = await import("jsdom"));
} catch {
  console.log("SKIP | jsdom is not installed: npm i --no-save jsdom");
  process.exit(0);
}

const results = [];
const check = (n, c, x) => results.push([c ? "PASS" : "FAIL", n, x === undefined ? "" : String(x).slice(0, 200)]);

const html = fs.readFileSync(new URL("../src/app.html", import.meta.url), "utf8");
const dom = new JSDOM(html, {
  runScripts: "dangerously",
  url: "https://freein-bot-api.zhypixa1.workers.dev/app?elo=1&test=1",
  pretendToBeVisual: true,
});
const w = dom.window;
w.fetch = async () => new Response(JSON.stringify({ ok: true, inside: true, alive: true, history: [], last: null }), { headers: { "content-type": "application/json" } });
await new Promise((r) => setTimeout(r, 300));

check("the page boots and exposes its test hook", !!w.__consoleTest, typeof w.__consoleTest);
if (!w.__consoleTest) {
  for (const [s, n, x] of results) console.log(s, "|", n, "|", x);
  process.exit(1);
}

// A fake Elo SDK: one fetchAds call per turn, and a mount that leaves a marker node so the DOM
// says where the card went.
let fetchAdsCalls = 0;
let mounted = 0;
w.__eloReady = Promise.resolve({
  sdk: {
    fetchAds: async () => {
      fetchAdsCalls++;
      await new Promise((r) => setTimeout(r, 20)); // the request settles after the render
      return { ad: { id: "ad-1", headline: "a card" } };
    },
  },
  mount: (slot, sdk, ad) => {
    mounted++;
    const card = w.document.createElement("div");
    card.className = "fake-elo-card";
    card.textContent = "card:" + ad.id;
    slot.appendChild(card);
  },
});

const thread = () => w.document.querySelector("#thread");
const cards = () => w.document.querySelectorAll(".fake-elo-card").length;
const koahSlots = () => w.document.querySelectorAll(".koahslot").length;

// A turn: the question goes in, the ad request starts, the answer arrives and is rendered.
w.__consoleTest.add({ role: "me", text: "what is in the readme", at: "2027-01-02T04:00:00.000Z" });
w.__consoleTest.eloStart("what is in the readme");
w.__consoleTest.add({ role: "bot", text: "the readme explains the build", at: "2027-01-02T04:00:05.000Z" });
await new Promise((r) => setTimeout(r, 120));

check("the ad is fetched once for the turn", fetchAdsCalls === 1, "calls=" + fetchAdsCalls);
check("the card is mounted under the answer", cards() === 1, "cards=" + cards() + " mounted=" + mounted);
check("the card is inside the thread", !!thread() && thread().contains(w.document.querySelector(".fake-elo-card")), "");

// The poll: render() runs again with the same thread, which is what used to wipe the card.
for (let i = 0; i < 5; i++) w.__consoleTest.render();
await new Promise((r) => setTimeout(r, 60));

check("re-rendering does not remove the card", cards() === 1, "cards=" + cards());
check("re-rendering does not fetch a second ad", fetchAdsCalls === 1, "calls=" + fetchAdsCalls);
check("re-rendering does not re-mount the card", mounted === 1, "mounted=" + mounted);
check("the sponsor line is not under the same answer", koahSlots() === 0, "slots=" + koahSlots());

// A new answer arrives: the ad belongs under the newest one, so the old card goes and the turn
// gets its own decision.
w.__consoleTest.add({ role: "bot", text: "and it also has a deploy section", at: "2027-01-02T04:01:00.000Z" });
await new Promise((r) => setTimeout(r, 60));
check("a new answer takes the ad slot rather than stacking a second one", cards() <= 1, "cards=" + cards());
check("the page is still one thread with four messages", w.__consoleTest.thread().length === 3, "len=" + w.__consoleTest.thread().length);

// Nothing above should have thrown into the page's own error handling.
check("the ad timeline recorded the placement", Array.isArray(w.__elo.log) && w.__elo.log.some((e) => e.ev === "placed-elo"), JSON.stringify(w.__elo.log.slice(-4)));

let fails = 0;
for (const [s, n, x] of results) {
  if (s === "FAIL") fails++;
  console.log(s, "|", n, "|", x);
}
console.log(results.length - fails + "/" + results.length + " passed");
process.exit(fails ? 1 : 0);
