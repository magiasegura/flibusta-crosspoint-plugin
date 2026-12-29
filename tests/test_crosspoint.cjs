// Run with: node --test tests/test_crosspoint.cjs
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const {test} = require("node:test");
const {runInNewContext} = require("node:vm");

const source = readFileSync(resolve(__dirname, "../flibusta/plugin.js"), "utf8");

test("OTA preserves settings and the reader session, and sends codes only in the POST body", () => {
  const manifest = require("../flibusta/manifest.json");
  const device = require("../flibusta/device.json");
  assert.equal(manifest.name, "flibusta");
  assert.equal(manifest.ui.schema, 1);
  assert.ok(manifest.ui.home.books >= 1 && manifest.ui.home.books <= device.browse.page_size);
  assert.equal(typeof manifest.ui.home.show_intro, "boolean");
  assert.match(manifest.ui.details, /\{hint\}/);
  assert.deepEqual([...manifest.files].sort(), ["README.md", "device.json", "manifest.json", "plugin.js"]);
  assert.deepEqual(device.config, {file: "config.json"});
  assert.deepEqual(device.token, {file: "token.json", path: "access_token"});
  assert.equal(device.auth.type, "password");
  assert.equal(device.auth.request.method, "POST");
  assert.equal(device.auth.request.url, "{cfg.server}/api/crosspoint/start");
  assert.equal(device.browse.method, "POST");
  assert.equal(device.browse.search.url ?? device.browse.url, "{cfg.server}/api/crosspoint/catalog");
  assert.equal(device.browse.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(device.browse.headers.Authorization, "Bearer {token}");
  assert.equal(device.browse.fields.description, "description"); // Details before Fetch, including on hints
  assert.deepEqual(device.browse.lists, [{title: "Новинки · Поиск справа"}]);
  assert.equal(device.browse.page_size, 8);
  assert.equal(manifest.ui.home.books, 8);
  assert.match(device.description, /Недавно добавленные книги.*лупу/);
  assert.equal(manifest.description, device.description);
  assert.equal(device.browse.body, "home=recent");
  assert.match(device.browse.search.body, /&home=recent/);
  assert.match(device.browse.search.body, /(?:^|&)intro=1(?:&|$)/);
  assert.match(device.browse.search.body, /(?:^|&)q=\{query\}(?:&|$)/);
});

async function setup({status = 200, body = '{"reader_login":true}', writeError = false, config,
  token, updater, failAfter, failedReadback = false, sessionStatus = 200,
  root = "/plugins", capabilities = "catalog.bundle_install,catalog.version_tracking", updaterExists = false,
  mkdirError = false, otaAvailable = true, updaterName = "flibusta-update", mkdirRace = false} = {}) {
  let render, submit, saveFolder, enableOta;
  const server = {value: "https://library.example/"};
  const help = {};
  const folder = {value: "/Books/Flibusta"};
  const button = {disabled: false};
  const folderButton = {disabled: false, addEventListener: (_event, handler) => { saveFolder = handler; }};
  const otaButton = {disabled: false, addEventListener: (_event, handler) => { enableOta = handler; }};
  const message = {textContent: ""};
  const writes = [], requests = [], localRequests = [];
  const form = {
    elements: {server, dest_dir: folder},
    querySelector: (selector) => selector === "[data-save-folder]" ? folderButton : button,
    addEventListener: (_event, handler) => { submit = handler; }
  };
  const container = {querySelector: (selector) => {
    if (selector === "[data-help]") return help;
    if (selector === "form") return form;
    return selector === "[data-enable-ota]" ? otaButton : message;
  }};
  runInNewContext(source, {
    CrossPoint: {registerPlugin: (fn) => { render = fn; }},
    TextEncoder, URL, URLSearchParams, FormData, btoa,
    fetch: async (url, options) => {
      localRequests.push({url, options});
      if (url === "/api/status") return {ok: true, json: async () => ({pluginCapabilities: capabilities})};
      if (url.startsWith("/api/files?")) return {ok: true, json: async () =>
        updaterExists || (mkdirRace && localRequests.some((request) => request.url === "/mkdir"))
          ? [{name: updaterName, isDirectory: true}] : []};
      if (url === "/mkdir") return {ok: !mkdirError && !mkdirRace, status: mkdirRace ? 400 : mkdirError ? 500 : 200,
        text: async () => mkdirRace ? "Folder already exists" : "Failed to create folder"};
      if (url.includes("manifest.json")) return {ok: true, json: async () => require("../flibusta/manifest.json")};
      const data = url.includes("token.json") ? token : url.includes("device.json") ? updater : config;
      return {ok: !!data, status: data ? 200 : 404, json: async () => data};
    }
  });
  assert.equal(typeof render, "function", "register synchronously for the CrossPoint loader");
  await render(container, {
    dir: root + "/flibusta",
    relay: async (...args) => {
      requests.push(args);
      if (args[1].endsWith("/me")) return {status: sessionStatus, body: '{"connected":true}'};
      if (args[1].endsWith("/updates")) return {status: otaAvailable ? 200 : 404,
        body: otaAvailable ? '{"items":[{"id":"flibusta","base":"https://example/","files":["device.json","plugin.js","README.md","manifest.json"]}]}' : "<html>Old server</html>"};
      return {status, body};
    },
    writeFile: async (path, encoded) => {
      if (writeError) throw new Error("SD full");
      const data = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
      writes.push({path, data});
      if (failedReadback) return;
      if (path.endsWith("/config.json")) config = data;
      if (path.endsWith("/token.json")) token = data;
      if (path.endsWith("/device.json")) updater = data;
      if (writes.length === failAfter) throw new Error("SD interrupted");
    }
  });
  if (!config) server.value = "https://library.example/";
  const startupRequests = requests.splice(0);
  return {startupRequests, stored: () => ({config, token, updater}), server, help, folder, button, message, writes, requests, localRequests, saveFolder, enableOta,
    submit: () => submit({preventDefault() {}})};
}

test("first setup needs only the address, then explains code entry on the reader", async () => {
  const page = await setup();
  assert.ok(!source.includes('name="code"'));
  page.server.value = "library.example";
  await page.submit();
  assert.equal(page.requests[0][1], "https://library.example/api/crosspoint/status");
  assert.deepEqual(page.writes, [{path: "/plugins/flibusta/config.json",
    data: {server: "https://library.example", dest_dir: "/Books/Flibusta"}}]);
  assert.match(page.message.textContent, /\/web.*лупу.*8 цифр/);
  assert.equal(page.button.textContent, "Проверить подключение");
  assert.equal(page.help.hidden, true);
});

test("wrong library or an old server cannot replace settings", async () => {
  for (const opts of [{status: 404}, {body: "<html>"}, {body: "{}"}, {body: '{"device_code":true}'}]) {
    const page = await setup(opts);
    await page.submit();
    assert.equal(page.writes.length, 0);
    assert.match(page.message.textContent, /Проверьте адрес/);
  }
});

test("a successful SD write is checked before reporting success", async () => {
  const page = await setup({failedReadback: true});
  await page.submit();
  assert.match(page.message.textContent, /не сохранились/);
});

test("check connection distinguishes active and expired reader sessions", async () => {
  for (const sessionStatus of [200, 401]) {
    const page = await setup({config: {server: "https://library.example"},
      token: {access_token: "reader"}, sessionStatus});
    await page.submit();
    assert.equal(page.writes.length, 0);
    assert.equal(page.requests[1][2].Authorization, "Bearer reader");
    assert.match(page.message.textContent, sessionStatus === 200 ? /Подключено/ : /\/web.*лупу.*8 цифр/);
  }
});

test("changing libraries clears the old token before saving a different address", async () => {
  const page = await setup({config: {server: "https://old.example"}, token: {access_token: "secret"}});
  page.server.value = "https://new.example";
  await page.submit();
  assert.deepEqual(page.writes[0], {path: "/plugins/flibusta/token.json", data: {}});
  assert.equal(page.writes[1].data.server, "https://new.example");
  assert.ok(!JSON.stringify(page.requests).includes("secret"));
});

test("invalid URL schemes and credentials never reach the relay", async () => {
  for (const url of ["javascript:alert(1)", "ftp://library.example", "https://user:pass@library.example"]) {
    const page = await setup();
    page.server.value = url;
    await page.submit();
    assert.equal(page.requests.length, 0);
    assert.equal(page.writes.length, 0);
  }
});

test("a failed SD write cannot report a successful connection", async () => {
  const page = await setup({writeError: true});
  await page.submit();
  assert.equal(page.message.textContent, "SD full");
  assert.equal(page.button.disabled, false);
});

test("changing the folder preserves the server and session without another login", async () => {
  const config = {server: "https://library.example", dest_dir: "/Old"};
  const page = await setup({config});
  assert.equal(page.folder.value, "/Old");
  page.folder.value = " /Книги//Фантастика/ ";
  page.server.value = "https://other.example";
  await page.saveFolder();
  assert.equal(page.requests.length, 0);
  assert.deepEqual(page.writes[0].data, {...config, dest_dir: "/Книги/Фантастика"});
  assert.match(page.message.textContent, /Папка сохранена/);
});

test("new setup uses the selected folder", async () => {
  const page = await setup();
  page.folder.value = "/Reading";
  await page.submit();
  assert.equal(page.writes[0].data.dest_dir, "/Reading");
  assert.match(page.message.textContent, /Библиотека доступна/);
});

test("empty folder uses the default and SD root is allowed", async () => {
  for (const [input, expected] of [["", "/Books/Flibusta"], ["/", "/"]]) {
    const page = await setup({config: {server: "https://library.example", access_token: "existing-token"}});
    page.folder.value = input;
    await page.saveFolder();
    assert.equal(page.writes[0].data.dest_dir, expected);
  }
});

test("missing configuration cannot be overwritten by a folder-only save", async () => {
  const page = await setup();
  await page.saveFolder();
  assert.equal(page.writes.length, 0);
  assert.match(page.message.textContent, /Сначала сохраните/);
});

test("invalid paths cannot overwrite settings or consume a login code", async () => {
  for (const folder of ["Books", "/Books/../Other", "/Books/.", "/Books\\Other", "/Books:Other", "/Books\nOther",
    "/Books..Archive", "/.crosspoint/wifi.json", "/.CROSSPOINT/OPDS.JSON.backup",
    "/ .crosspoint./koreader.json", "/CROSSP~1/Books", "/Books/CROSSP~1"]) {
    const page = await setup();
    page.folder.value = folder;
    await page.saveFolder();
    await page.submit();
    assert.equal(page.requests.length, 0);
    assert.equal(page.writes.length, 0);
    assert.match(page.message.textContent, /Укажите путь/);
  }
});

test("OTA installs a separate native updater without touching the session or book folder", async () => {
  for (const root of ["/plugins", "/.plugins", "/.crosspoint/plugins"]) {
    const config = {server: "https://library.example", access_token: "secret", dest_dir: "/Reading"};
    const page = await setup({config, root});
    await page.enableOta();
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0][0], "GET");
    assert.equal(page.requests[0][1], "https://library.example/api/crosspoint/updates");
    assert.ok(!JSON.stringify(page.requests).includes("secret"));
    assert.equal(page.writes.length, 1);
    assert.equal(page.writes[0].path, root + "/flibusta-update/device.json");
    const updater = page.writes[0].data;
    assert.equal(updater.browse.url, "https://library.example/api/crosspoint/updates");
    assert.equal(updater.download.dest_dir, root);
    assert.equal(updater.download.bundle.subdir, "{id}");
    assert.equal(updater.config, undefined);
    assert.equal(updater.token, undefined);
    assert.ok(!JSON.stringify(updater).includes("secret"));
    assert.match(page.message.textContent, /Обновления включены/);
    const mkdir = page.localRequests.find((request) => request.url === "/mkdir");
    assert.ok(mkdir.options.body instanceof FormData, "use the same multipart request as CrossPoint's file manager");
    assert.equal(mkdir.options.body.get("path"), root);
  }
});

test("OTA can reconfigure an existing updater without mkdir", async () => {
  const page = await setup({config: {server: "https://library.example"}, updaterExists: true});
  await page.enableOta();
  assert.equal(page.writes.length, 1);
  assert.ok(!page.localRequests.some((request) => request.url === "/mkdir"));
});

test("OTA recognizes an existing folder regardless of FAT filename case", async () => {
  const page = await setup({config: {server: "https://library.example"}, updaterExists: true,
    updaterName: "FLIBUSTA-UPDATE"});
  await page.enableOta();
  assert.ok(!page.localRequests.some((request) => request.url === "/mkdir"));
  assert.equal(page.writes.length, 1);
});

test("OTA rechecks a folder created between listing and mkdir", async () => {
  const page = await setup({config: {server: "https://library.example"}, mkdirRace: true});
  await page.enableOta();
  assert.equal(page.writes.length, 1);
  assert.match(page.message.textContent, /Обновления включены/);
});

test("a failed mkdir exposes the HTTP status, path and device response", async () => {
  const page = await setup({config: {server: "https://library.example"}, mkdirError: true});
  await page.enableOta();
  assert.equal(page.writes.length, 0);
  assert.match(page.message.textContent, /HTTP 500/);
  assert.match(page.message.textContent, /\/plugins\/flibusta-update/);
  assert.match(page.message.textContent, /Failed to create folder/);
});

test("unsupported firmware or failed folder creation cannot report OTA success", async () => {
  for (const options of [{capabilities: ""}, {mkdirError: true}, {config: undefined}, {otaAvailable: false}]) {
    const page = await setup({config: {server: "https://library.example"}, ...options});
    await page.enableOta();
    assert.equal(page.writes.length, 0);
    assert.doesNotMatch(page.message.textContent, /Обновления включены/);
    assert.equal(page.button.disabled, false);
  }
});

test("oversized UTF-8 settings preserve the existing configuration", async () => {
  const config = {server: "https://library.example", dest_dir: "/Old"};
  const page = await setup({config});
  page.folder.value = "/" + "Книги/".repeat(240);
  await page.saveFolder();
  assert.equal(page.writes.length, 0);
  assert.match(page.message.textContent, /2048/);
  page.folder.value = "/New";
  await page.saveFolder();
  assert.deepEqual(page.writes[0].data, {...config, dest_dir: "/New"});
});

test("new sign-in cannot replace working settings with an oversized configuration", async () => {
  const page = await setup();
  page.folder.value = "/" + "Книги/".repeat(240);
  await page.submit();
  assert.equal(page.writes.length, 0);
  assert.match(page.message.textContent, /2048/);
});

test("the config size limit counts bytes and accepts the boundary", async () => {
  const config = {server: "https://library.example", dest_dir: "/"};
  const overhead = Buffer.byteLength(JSON.stringify(config));
  const count = Math.floor((2048 - overhead) / 2);
  const folder = "/" + "я".repeat(count) + "a".repeat((2048 - overhead) % 2);
  const page = await setup({config});
  page.folder.value = folder;
  await page.saveFolder();
  assert.equal(Buffer.byteLength(JSON.stringify(page.writes[0].data)), 2048);
  page.folder.value = folder + "a";
  await page.saveFolder();
  assert.equal(page.writes.length, 1);
  assert.match(page.message.textContent, /2048/);
});

const original = {
  config: {server: "https://old.example", dest_dir: "/Reading"},
  token: {access_token: "private"},
  updater: {browse: {url: "https://old.example/api/crosspoint/updates"}, download: {dest_dir: "/.plugins"}}
};

test("changing server retargets a legacy updater without replacing its other settings", async () => {
  const page = await setup({...original, updaterExists: true, updaterName: "FLIBUSTA-UPDATE", root: "/.plugins"});
  page.server.value = "https://new.example";
  await page.submit();
  assert.equal(page.writes[0].path, "/.plugins/FLIBUSTA-UPDATE/device.json");
  assert.equal(page.stored().updater.browse.url, "https://new.example/api/crosspoint/updates");
  assert.deepEqual(page.stored().updater.download, original.updater.download);
  assert.deepEqual(page.stored().token, {});
  assert.equal(page.stored().config.dest_dir, "/Reading");
  assert.ok(!JSON.stringify(page.requests).includes("private"));
});

test("no write if new OTA unavailable or UTF-8 settings too large", async () => {
  for (const otaAvailable of [false, true]) {
    const page = await setup({...original, updaterExists: true, otaAvailable});
    page.server.value = "https://new.example";
    if (otaAvailable) page.folder.value = "/" + "я".repeat(1500);
    await page.submit();
    assert.equal(page.writes.length, 0);
    assert.deepEqual(page.stored(), original);
  }
});

test("restores address, OTA and token after each interrupted SD write", async () => {
  for (const failAfter of [1, 2, 3]) {
    const page = await setup({...original, updaterExists: true, failAfter});
    page.server.value = "https://new.example";
    await page.submit();
    assert.deepEqual(page.stored(), original);
    assert.match(page.message.textContent, /SD interrupted/);
  }
});

test("opening settings checks the saved session instead of trusting a token file", async () => {
  for (const sessionStatus of [200, 401, 503]) {
    const page = await setup({...original, sessionStatus});
    assert.equal(page.startupRequests[1][1], "https://old.example/api/crosspoint/me");
    assert.match(page.message.textContent, sessionStatus === 200 ? /Подключено/ :
      sessionStatus === 401 ? /\/web.*лупу.*8 цифр/ : /проверить вход/);
    assert.equal(page.writes.length, 0);
  }
});
