// The claim, not the queue: three runners pull at the same instant and each update goes to
// exactly one of them, one person's turns stay in order, and a runner that dies mid-turn does not
// strand a message. The Durable Object is driven directly against an in-memory storage with the
// same one-at-a-time transaction gate the real one has.
import { Queue } from "./_build/index.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("PASS |", name); }
  else { fail++; console.log("FAIL |", name, extra === undefined ? "" : "| " + JSON.stringify(extra)); }
}

function makeState() {
  const map = new Map();
  let lock = Promise.resolve();
  const rows = { gets: 0, puts: 0 };
  const api = {
    rows,
    async get(k) { rows.gets++; return map.has(k) ? structuredClone(map.get(k)) : undefined; },
    async put(k, v) { rows.puts++; map.set(k, structuredClone(v)); },
    async delete(k) { map.delete(k); },
    async transaction(fn) {
      // Serialised like the DO's input gate: the read and the write inside the callback cannot
      // interleave with another caller, which is what makes "still unclaimed" and "mark claimed"
      // one step.
      const run = lock.then(() => fn({ get: api.get, put: api.put }));
      lock = run.then(() => {}, () => {});
      return run;
    },
  };
  return { state: { storage: api }, map, rows };
}

const doFetch = (dobj, path, init) => dobj.fetch(new Request("https://q" + path, init)).then((r) => r.json());
const push = (dobj, item) => doFetch(dobj, "/push", { method: "POST", body: JSON.stringify(item) });
const pull = (dobj, q = "") => doFetch(dobj, "/pull" + q);
const ack = (dobj, body) => doFetch(dobj, "/ack", { method: "POST", body: JSON.stringify(body) });

// 1. three runners, three people, one instant
{
  const { state } = makeState();
  const dobj = new Queue(state, {});
  await push(dobj, { chat: "app:a", text: "one", message_id: "m1" });
  await push(dobj, { chat: "app:b", text: "two", message_id: "m2" });
  await push(dobj, { chat: "app:c", text: "three", message_id: "m3" });
  const [r1, r2, r3] = await Promise.all([pull(dobj, "?owner=r1"), pull(dobj, "?owner=r2"), pull(dobj, "?owner=r3")]);
  const got = [...r1.updates, ...r2.updates, ...r3.updates];
  check("three runners each get exactly one update", got.length === 3 && r1.updates.length === 1 && r2.updates.length === 1 && r3.updates.length === 1, [r1, r2, r3]);
  check("no update is handed to two runners", new Set(got.map((u) => u.id)).size === 3, got.map((u) => u.id));
  check("the claim carries the runner's name and a lease", got.every((u) => u.owner && u.lease_until > Date.now()), got);
  const again = await pull(dobj, "?owner=r4");
  check("a fourth runner gets nothing while all three are held", again.updates.length === 0, again);
}

// 2. one person, two messages: the second waits for the first
{
  const { state, map } = makeState();
  const dobj = new Queue(state, {});
  await push(dobj, { chat: "app:a", text: "first", message_id: "m1" });
  await push(dobj, { chat: "app:a", text: "second", message_id: "m2" });
  await push(dobj, { chat: "app:b", text: "other person", message_id: "m3" });
  const a = await pull(dobj, "?owner=r1");
  check("the first turn of a chat is the one handed out", a.updates[0] && a.updates[0].text === "first", a.updates);
  const b = await pull(dobj, "?owner=r2");
  check("another person's turn goes out while the first is held", b.updates[0] && b.updates[0].chat === "app:b", b.updates);
  const c = await pull(dobj, "?owner=r3");
  check("the same person's second message does not go out behind their first", c.updates.length === 0, c.updates);
  await ack(dobj, { chat: "app:a" });
  const d = await pull(dobj, "?owner=r3");
  check("and it goes out once the first is answered", d.updates[0] && d.updates[0].text === "second", d.updates);
}

// 3. a runner that dies mid-turn does not strand the message
{
  const { state, map } = makeState();
  const dobj = new Queue(state, {});
  await push(dobj, { chat: "app:a", text: "only", message_id: "m1" });
  const first = await pull(dobj, "?owner=dead&lease_ms=5000");
  check("a runner claims the turn", first.updates.length === 1, first);
  const held = await pull(dobj, "?owner=other");
  check("while the lease holds, nobody else gets it", held.updates.length === 0, held);
  // The runner dies: the lease runs out rather than being released. The queue is the object's own
  // memory now - that is what makes a held poll cost no storage rows - so the clock is moved on the
  // copy the object reads, which is the same thing the storage edit used to do.
  dobj._q.forEach((it) => { it.lease_until = Date.now() - 1; });
  const second = await pull(dobj, "?owner=other");
  check("after the lease expires the turn is claimable again", second.updates.length === 1 && second.updates[0].id === first.updates[0].id, second.updates);
  check("and it says how many times it has been tried", second.updates[0].attempts === 2, second.updates[0]);
}

// 4. a reply completes the turn, so it is not handed out again
{
  const { state } = makeState();
  const dobj = new Queue(state, {});
  await push(dobj, { chat: "app:a", text: "first", message_id: "m1" });
  await push(dobj, { chat: "app:a", text: "second", message_id: "m2" });
  const a = await pull(dobj, "?owner=r1");
  const done = await ack(dobj, { chat: "app:a" });
  check("an ack by chat removes the turn that was answered", done.ok && done.removed === a.updates[0].id, done);
  const b = await pull(dobj, "?owner=r2");
  check("and only that one: the next message is still there", b.updates[0] && b.updates[0].text === "second", b.updates);
  const byId = await ack(dobj, { id: b.updates[0].id });
  check("an ack by id removes the same way", byId.removed === b.updates[0].id, byId);
  const empty = await pull(dobj, "?owner=r3");
  check("with everything answered the queue is empty", empty.updates.length === 0, empty);
}

// 5. ten updates, five runners, nothing lost and nothing doubled
{
  const { state } = makeState();
  const dobj = new Queue(state, {});
  for (let i = 0; i < 10; i++) await push(dobj, { chat: "app:c" + i, text: "t" + i, message_id: "m" + i });
  const results = await Promise.all(Array.from({ length: 5 }, (_, i) => pull(dobj, "?owner=r" + i + "&max=2")));
  const ids = results.flatMap((r) => r.updates.map((u) => u.id));
  check("five runners taking two each get ten distinct updates", ids.length === 10 && new Set(ids).size === 10, ids.length);
}

// 6. two answers for one conversation both arrive, in the order they were produced
{
  const { state } = makeState();
  const dobj = new Queue(state, {});
  const put = (item) => doFetch(dobj, "/last?k=conv1", { method: "POST", body: JSON.stringify(item) });
  const get = () => doFetch(dobj, "/last?k=conv1");
  await put({ at: "2027-01-02T10:00:01.000Z", text: "the first answer" });
  await put({ at: "2027-01-02T10:00:02.000Z", text: "the second answer" });
  const one = await get();
  const two = await get();
  check("the first read gets the first answer", one.last && one.last.text === "the first answer", one);
  check("the second read gets the second, not the same one again", two.last && two.last.text === "the second answer", two);
  const three = await get();
  check("after both are read the newest stands in, so a reload is not blank", three.last && three.last.text === "the second answer", three);
}

// 7. the long poll: held while there is nothing, back the moment there is
{
  const { state } = makeState();
  const dobj = new Queue(state, {});
  const t0 = Date.now();
  const empty = await pull(dobj, "?owner=r1&wait=300");
  const held = Date.now() - t0;
  check("an empty long poll is held until its ceiling", held >= 280 && empty.updates.length === 0, { held });
  check("and says how long it waited", typeof empty.waited_ms === "number" && empty.waited_ms >= 250, empty);

  const t1 = Date.now();
  const fast = await pull(dobj, "?owner=r1&wait=0");
  const immediate = Date.now() - t1;
  check("wait=0 answers at once, which is what the cron drain uses", immediate < 150 && fast.updates.length === 0, { immediate });

  const pending = pull(dobj, "?owner=r1&wait=5000");
  await new Promise((r) => setTimeout(r, 120));
  await push(dobj, { chat: "app:a", text: "arrived while waiting", message_id: "w1" });
  const t2 = Date.now();
  const woke = await pending;
  const wokeIn = Date.now() - t2;
  check("a push wakes the held poll instead of waiting out the ceiling", woke.updates.length === 1 && woke.updates[0].text === "arrived while waiting", woke.updates);
  check("and it came back in well under the ceiling", woke.waited_ms < 1000, woke);
}

// 8. a wake that is missed still releases the poll within a fraction of a second
{
  const { state, map } = makeState();
  const dobj = new Queue(state, {});
  const pending = pull(dobj, "?owner=r1&wait=5000");
  await new Promise((r) => setTimeout(r, 60));
  // An item that appears in the queue without waking anybody, which is the case the re-check
  // exists for: the push lands in the gap between "nothing to claim" and "register the waiter".
  // The queue is the object's memory now, so that is where the item goes; a storage write is no
  // longer something the object reads, which is the whole point of the change.
  await dobj.ready();
  dobj._q.push({ id: "u-direct", chat: "app:direct", text: "landed quietly", ts: Date.now() });
  const t0 = Date.now();
  const got = await pending;
  const took = Date.now() - t0;
  check("a queued turn releases a held poll even with no wake", got.updates.length === 1 && got.updates[0].id === "u-direct", got.updates);
  check("and it does so in a fraction of a second, not at the ceiling", took < 500, { took });
}

// 9. a held poll costs no storage rows at all - the reason the object died on 2 Jan 2027
{
  const { state, rows } = makeState();
  const dobj = new Queue(state, {});
  await push(dobj, { chat: "app:warm", text: "warm", message_id: "w0" });
  await pull(dobj, "?owner=warm");
  const before = { ...rows };
  const pending = pull(dobj, "?owner=r1&wait=800");
  await new Promise((r) => setTimeout(r, 700));
  await pending;
  const held = { gets: rows.gets - before.gets, puts: rows.puts - before.puts };
  check("an 800 ms held poll reads nothing from storage", held.gets === 0, held);
  check("and writes nothing to storage", held.puts === 0, held);
}

console.log("\n" + pass + "/" + (pass + fail) + " passed");
if (fail) process.exit(1);
