const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(
  path.join(__dirname, "../public/twitch-follows.html"),
  "utf8",
);
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1])
  .find((source) => source.includes("function toggleTheme()"))
  .replace(/\n  loadHosts\(\);[\s\S]*$/, "\n");

function element() {
  const classes = new Set();
  return {
    innerHTML: "",
    textContent: "",
    className: "",
    style: {},
    dataset: {},
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      contains: (name) => classes.has(name),
      toggle(name, enabled) {
        if (enabled) classes.add(name);
        else classes.delete(name);
      },
    },
    addEventListener() {},
    querySelectorAll: () => [],
    appendChild() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
  };
}

// Evaluate only the browser script, with a tiny DOM and controlled GET
// transport. Initialization is suppressed; no application service or action
// endpoint is called by these tests.
function dashboard() {
  const elements = Object.fromEntries(
    [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => [match[1], element()]),
  );
  const requests = [];
  const timers = new Map();
  let nextTimer = 0;
  const context = vm.createContext({
    AbortController,
    URLSearchParams,
    document: {
      documentElement: element(),
      getElementById: (id) => elements[id] || null,
      querySelectorAll: () => [],
      createElement: element,
      addEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval() {
      throw new Error("Dashboard initialization was not suppressed");
    },
    fetch(url, options = {}) {
      assert.equal(options.method || "GET", "GET");
      assert.match(
        url,
        /^\/admin\/twitch-follow\/(?:hosts|fleet|jobs(?:\?limit=30|\/[^/?]+)?)$/,
      );
      return new Promise((resolve, reject) => {
        const request = {
          url,
          signal: options.signal,
          resolve(data) {
            resolve({ ok: true, status: 200, json: async () => data });
          },
          reject(message) {
            reject(new Error(message));
          },
        };
        options.signal?.addEventListener(
          "abort",
          () => {
            const error = new Error("Aborted");
            error.name = "AbortError";
            reject(error);
          },
          { once: true },
        );
        requests.push(request);
      });
    },
  });
  vm.runInContext(script, context, { filename: "twitch-follows.inline.js" });
  return {
    elements,
    requests,
    timers,
    run: (source) => vm.runInContext(source, context),
    expireRequests() {
      for (const [id, timer] of [...timers]) {
        assert.equal(timer.delay, 15000);
        timers.delete(id);
        timer.callback();
      }
    },
  };
}

const job = (name = "Sample record") => ({
  _id: "sample-record",
  channelDisplayName: name,
  channelLogin: "sample_record",
  status: "done",
  delivered: 0,
  requestedCount: 1,
  failed: 0,
  skipped: 0,
  avgGapMs: 1000,
  jitter: 0,
});
const fleet = { ready: 1, pool: 2, total: 3, hostBreakdown: {} };
const markup = '<img src=x onerror="window.injected=true">';

test("malformed fleet data is unavailable rather than a successful summary", async () => {
  for (const payload of [
    {},
    { ...fleet, ready: markup },
    { ...fleet, total: -1 },
    { ...fleet, hostBreakdown: [] },
    { ...fleet, hostBreakdown: { local: markup } },
  ]) {
    const page = dashboard();
    const pending = page.run("loadFleet()");
    page.requests[0].resolve(payload);
    await pending;
    assert.match(page.elements.fleetRefresh.textContent, /unavailable/i);
    assert.match(page.elements.fleetBar.innerHTML, /Invalid fleet summary/);
    assert.ok(!page.elements.fleetBar.innerHTML.includes("undefined"));
    assert.ok(!page.elements.fleetBar.innerHTML.includes(markup));
  }
});

for (const [call, id] of [
  ["loadHosts()", "hostChips"],
  ["loadJobs()", "jobs"],
  ["loadFleet()", "fleetBar"],
  ['openDetail("record")', "detailBody"],
]) {
  test(`${call} renders API failures as escaped text`, async () => {
    const page = dashboard();
    const pending = page.run(call);
    assert.equal(page.requests.length, 1);
    page.requests[0].reject(markup);
    await pending;
    assert.ok(!page.elements[id].innerHTML.includes(markup));
    assert.match(page.elements[id].innerHTML, /&lt;img/);
    assert.equal(page.timers.size, 0);
  });
}

for (const [call, payload, statusId] of [
  ["loadJobs()", { jobs: [] }, "jobsRefresh"],
  ["loadFleet()", fleet, "fleetRefresh"],
]) {
  test(`${call} keeps only one GET in flight and reports recovery`, async () => {
    const page = dashboard();
    const first = page.run(call);
    const overlapping = page.run(call);
    assert.equal(page.requests.length, 1);
    page.requests[0].resolve(payload);
    await Promise.all([first, overlapping]);
    assert.match(page.elements[statusId].textContent, /updated/i);
    assert.equal(page.timers.size, 0);

    const failed = page.run(call);
    assert.equal(page.requests.length, 2);
    page.requests[1].reject("Stats unavailable");
    await failed;
    assert.match(page.elements[statusId].textContent, /unavailable/i);

    const recovered = page.run(call);
    assert.equal(page.requests.length, 3);
    page.requests[2].resolve(payload);
    await recovered;
    assert.match(page.elements[statusId].textContent, /updated/i);
    assert.equal(page.timers.size, 0);
  });

  test(`${call} times out a hung GET and releases the next refresh`, async () => {
    const page = dashboard();
    const pending = page.run(call);
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0].signal.aborted, false);
    page.expireRequests();
    await pending;
    assert.equal(page.requests[0].signal.aborted, true);
    assert.match(page.elements[statusId].textContent, /unavailable/i);
    const errorContent =
      page.elements.jobs.innerHTML + page.elements.fleetBar.innerHTML;
    assert.match(errorContent, /timed out/i);

    const next = page.run(call);
    assert.equal(page.requests.length, 2);
    page.requests[1].resolve(payload);
    await next;
    assert.match(page.elements[statusId].textContent, /updated/i);
    assert.equal(page.timers.size, 0);
  });
}

for (const olderFailure of [false, true]) {
  test(`details ignore an older ${olderFailure ? "error" : "success"} after the newest selection`, async () => {
    const page = dashboard();
    const old = page.run('openDetail("old")');
    const newest = page.run('openDetail("new")');
    page.requests[1].resolve({ job: job("Newest selection"), logs: [] });
    await newest;
    const title = page.elements.detailTitle.textContent;
    const body = page.elements.detailBody.innerHTML;
    assert.match(title, /Newest selection/);
    if (olderFailure) page.requests[0].reject("Older failure");
    else page.requests[0].resolve({ job: job("Older selection"), logs: [] });
    await old;
    assert.equal(page.elements.detailTitle.textContent, title);
    assert.equal(page.elements.detailBody.innerHTML, body);
  });
}

test("a newer details failure cannot be replaced by an older success", async () => {
  const page = dashboard();
  const old = page.run('openDetail("old")');
  const newest = page.run('openDetail("new")');
  page.requests[1].reject("Current selection unavailable");
  await newest;
  const title = page.elements.detailTitle.textContent;
  const body = page.elements.detailBody.innerHTML;
  assert.match(body, /Current selection unavailable/);
  page.requests[0].resolve({ job: job("Older selection"), logs: [] });
  await old;
  assert.equal(page.elements.detailTitle.textContent, title);
  assert.equal(page.elements.detailBody.innerHTML, body);
});

for (const failure of [false, true]) {
  test(`closing details invalidates a pending ${failure ? "error" : "success"}`, async () => {
    const page = dashboard();
    const pending = page.run('openDetail("record")');
    page.run("closeDetail()");
    const title = page.elements.detailTitle.textContent;
    const body = page.elements.detailBody.innerHTML;
    assert.equal(page.elements.detailModal.classList.contains("open"), false);
    if (failure) page.requests[0].reject("No longer selected");
    else page.requests[0].resolve({ job: job("No longer selected"), logs: [] });
    await pending;
    assert.equal(page.elements.detailTitle.textContent, title);
    assert.equal(page.elements.detailBody.innerHTML, body);
    assert.equal(page.elements.detailModal.classList.contains("open"), false);
  });
}

test("job cards display escaped terminal explanations", () => {
  const page = dashboard();
  const record = { ...job(), lastMessage: `Stopped: ${markup}` };
  const rendered = page.run(`renderJob(${JSON.stringify(record)})`);
  assert.match(rendered, /Stopped: &lt;img/);
  assert.ok(!rendered.includes(markup));
});
