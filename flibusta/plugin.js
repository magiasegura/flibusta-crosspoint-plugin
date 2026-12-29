// CrossPoint API: https://github.com/crosspoint-reader/crosspoint-reader/blob/develop/docs/sd-plugins.md
CrossPoint.registerPlugin(async (container, api) => {
  container.innerHTML = `
    <section lang="ru" style="max-width:32rem;line-height:1.45;overflow-wrap:anywhere">
      <h2>Flibusta</h2>
      <form>
        <label><strong>Адрес библиотеки</strong>
          <input name="server" type="text" inputmode="url" autocomplete="url" autocapitalize="off"
            spellcheck="false" placeholder="https://books.example.org" required
            style="display:block;width:100%;box-sizing:border-box;font-size:1rem;padding:10px;margin:6px 0">
        </label>
        <div data-help>Скопируйте адрес из сообщения бота по команде <b>/web</b>.</div>
        <button type="submit" class="btn-add" style="min-height:44px;width:100%;margin-top:12px">Сохранить адрес</button>
        <p role="status" aria-live="polite"></p>
        <details>
          <summary style="cursor:pointer;padding:12px 0"><strong>Дополнительно</strong></summary>
          <label>Куда сохранять книги
            <input name="dest_dir" type="text" value="/Books/Flibusta"
              style="display:block;width:100%;box-sizing:border-box;font-size:1rem;padding:10px;margin:6px 0">
          </label>
          <button type="button" class="btn-small" data-save-folder style="min-height:44px">Сохранить папку</button>
          <p><button type="button" class="btn-small" data-enable-ota style="min-height:44px">Включить обновления по Wi-Fi</button></p>
          <p>Чтобы выйти на всех устройствах, отправьте боту <b>/web_logout</b>.</p>
        </details>
      </form>
    </section>`;

  const form = container.querySelector("form");
  const serverInput = form.elements.server;
  const folderInput = form.elements.dest_dir;
  const button = form.querySelector('[type="submit"]');
  const folderButton = form.querySelector("[data-save-folder]");
  const otaButton = container.querySelector("[data-enable-ota]");
  const help = container.querySelector("[data-help]");
  const status = container.querySelector('[role="status"]');
  const instructions = "Выключите веб-сервер читалки. Отправьте боту /web. На читалке откройте Flibusta, нажмите лупу справа вверху и введите 8 цифр из ответа.";
  let savedConfig = {};
  const updateButton = () => {
    const saved = !!savedConfig.server && serverInput.value.trim() === savedConfig.server;
    button.textContent = saved ? "Проверить подключение" : "Сохранить адрес";
    help.hidden = saved;
  };
  serverInput.oninput = updateButton;
  const path = (name) => api.dir + "/" + name;
  const destination = () => {
    const value = folderInput.value.trim() || "/Books/Flibusta";
    const parts = value.split("/").filter(Boolean);
    // Match ProtectedPaths.h, including the names SdFat actually opens.
    const canonical = parts.map((part) => part.replace(/^ +|[. ]+$/g, "")).filter(Boolean);
    const normalized = "/" + canonical.join("/").toLowerCase();
    const sensitive = ["wifi.json", "opds.json", "koreader.json"].some(
      (name) => normalized.startsWith("/.crosspoint/" + name)
    );
    const alias = canonical.slice(0, 2).some((part) => {
      const dot = part.indexOf(".");
      const tilde = part.indexOf("~");
      const baseLength = dot < 0 ? part.length : dot;
      const extensionLength = dot < 0 ? 0 : part.length - dot - 1;
      return tilde >= 0 && /[1-9]/.test(part.charAt(tilde + 1)) && baseLength <= 8 && extensionLength <= 3;
    });
    if (!value.startsWith("/") || /[\\:*?"<>|\x00-\x1f\x7f]/.test(value) ||
        value.includes("..") || parts.includes(".") || sensitive || alias) {
      throw new Error("Укажите путь от корня SD-карты, например /Books. Защищённые пути, имена с .., " +
        "короткие имена вида CROSSP~1 и символы \\ : * ? \" < > | запрещены прошивкой.");
    }
    return "/" + parts.join("/");
  };
  const absolute = (name) => name.startsWith("/") ? name : path(name);
  const encode = (value) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    if (bytes.length > 2048) {
      throw new Error("Настройки превышают лимит читалки 2048 байт. Сократите адрес сервера или путь папки.");
    }
    return btoa(String.fromCharCode(...bytes));
  };
  const readJson = async (name) => {
    const response = await fetch("/download?path=" + encodeURIComponent(absolute(name)), {cache: "no-store"});
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Не удалось прочитать настройки. Проверьте SD-карту.");
    return response.json();
  };
  const saveFiles = async (changes) => {
    // Preflight every file, including the rollback data, before changing anything.
    const plan = [];
    for (const [file, value] of changes) {
      const previous = await readJson(file);
      if (JSON.stringify(previous) === JSON.stringify(value)) continue;
      plan.push({file, value, next: encode(value), old: encode(previous || {}), previous});
    }
    const attempted = [];
    try {
      for (const step of plan) {
        attempted.push(step);
        await api.writeFile(absolute(step.file), step.next);
        const actual = await readJson(step.file);
        if (JSON.stringify(actual) !== JSON.stringify(step.value)) {
          throw new Error("Настройки не сохранились. Проверьте SD-карту и повторите.");
        }
      }
    } catch (error) {
      let failed = false;
      let safeToRestoreToken = true;
      for (const step of attempted.reverse()) {
        // Never put an old credential alongside an unverified new address.
        if (step.file === "token.json" && !safeToRestoreToken) continue;
        try {
          const actual = await readJson(step.file).catch(() => undefined);
          if (JSON.stringify(actual) === JSON.stringify(step.previous)) continue;
          await api.writeFile(absolute(step.file), step.old);
          if (JSON.stringify(await readJson(step.file)) !== JSON.stringify(step.previous || {})) {
            throw new Error();
          }
        } catch {
          failed = true;
          if (step.file === "config.json") safeToRestoreToken = false;
        }
      }
      if (failed) throw new Error("Не удалось восстановить настройки. Проверьте SD-карту и адрес библиотеки.");
      throw error;
    }
  };
  const useConfig = (config) => {
    savedConfig = config;
    serverInput.value = config.server || "";
    folderInput.value = config.dest_dir || "/Books/Flibusta";
    updateButton();
  };
  const checkLibrary = async (base) => {
    const result = await api.relay("GET", base + "/api/crosspoint/status", {}, "");
    let supported = false;
    try { supported = JSON.parse(result.body).reader_login === true; } catch { /* Older library. */ }
    if (result.status !== 200 || !supported) {
      throw new Error("Библиотека недоступна. Проверьте адрес и Wi-Fi или обновите сервер библиотеки.");
    }
  };
  const showSession = async () => {
    const token = (await readJson("token.json"))?.access_token;
    if (token) {
      const session = await api.relay("GET", savedConfig.server + "/api/crosspoint/me",
        {Authorization: "Bearer " + token}, "");
      if (session.status === 200 && JSON.parse(session.body).connected === true) {
        status.textContent = "Подключено. На главном экране — недавно добавленные книги. Для поиска нажмите лупу справа вверху и введите название или автора.";
        return;
      }
      if (session.status !== 401) throw new Error("Не удалось проверить вход. Повторите позже.");
    }
    status.textContent = "Библиотека доступна. " + instructions;
  };
  const busy = (value) => {
    serverInput.disabled = folderInput.disabled = button.disabled = folderButton.disabled = otaButton.disabled = value;
  };
  busy(true);
  try {
    useConfig(await readJson("config.json") || {});
    if (savedConfig.server) {
      status.textContent = "Проверяем подключение…";
      await checkLibrary(savedConfig.server);
      await showSession();
    }
  } catch (error) {
    status.textContent = error.message || "Не удалось проверить подключение. Проверьте Wi-Fi.";
  } finally {
    busy(false);
  }

  const root = api.dir.slice(0, api.dir.lastIndexOf("/"));
  const name = "flibusta-update";
  const findUpdater = async () => {
    const listing = await fetch("/api/files?path=" + encodeURIComponent(root), {cache: "no-store"});
    if (!listing.ok) throw new Error("Не удалось прочитать папку плагинов: HTTP " + listing.status);
    return (await listing.json()).find((entry) => entry.name.toLowerCase() === name);
  };
  const updaterFor = async (server) => {
    const labels = (await readJson("manifest.json").catch(() => null))?.ui?.updater;
    return {
      title: labels?.title || "Обновить Flibusta",
      description: labels?.description || "Обновление плагина по Wi-Fi.",
      browse: {
        url: server + "/api/crosspoint/updates", items: "items",
        fields: {id: "id", title: "title", version: "version", description: "description"},
        compatibility: {firmware_family: "compatibility.firmware_family",
          plugin_api_min: "compatibility.plugin_api_min", requires: "compatibility.requires"}
      },
      download: {dest_dir: root, bundle: {base: "base", files: "files", subdir: "{id}"}}
    };
  };
  const checkUpdates = async (base) => {
    const catalog = await api.relay("GET", base + "/api/crosspoint/updates", {}, "");
    let release;
    try { release = JSON.parse(catalog.body); } catch { /* Old or unavailable server. */ }
    if (catalog.status !== 200 || !release?.items?.some(item => item.id === "flibusta" &&
        item.base && ["device.json", "manifest.json", "plugin.js", "README.md"].every(f => item.files?.includes(f)))) {
      throw new Error("На этом сервере нет обновлений Flibusta. Прежние настройки сохранены.");
    }
  };

  otaButton.addEventListener("click", async () => {
    if (button.disabled) return;
    busy(true);
    try {
      if (!savedConfig.server) throw new Error("Сначала сохраните адрес библиотеки.");
      const response = await fetch("/api/status");
      if (!response.ok) throw new Error("Не удалось проверить возможности читалки.");
      const capabilities = ((await response.json()).pluginCapabilities || "").split(",");
      if (!["catalog.bundle_install", "catalog.version_tracking"].every((value) => capabilities.includes(value))) {
        throw new Error("Эта версия CrossPoint не поддерживает обновления плагинов.");
      }
      await checkUpdates(savedConfig.server);
      let existing = await findUpdater();
      if (existing && !existing.isDirectory) throw new Error("Удалите файл flibusta-update: он мешает создать папку OTA.");
      if (!existing) {
        // Match the multipart request used by CrossPoint's built-in file manager.
        const formData = new FormData();
        formData.append("name", name);
        formData.append("path", root);
        const created = await fetch("/mkdir", {method: "POST", body: formData});
        if (!created.ok) {
          const detail = (await created.text()).trim().slice(0, 200);
          if (created.status === 400 && detail === "Folder already exists") existing = await findUpdater();
          if (!existing?.isDirectory) {
            throw new Error("Не удалось создать " + root + "/" + name + ": HTTP " + created.status + " — " + detail);
          }
        }
      }
      await saveFiles([[root + "/" + (existing?.name || name) + "/device.json", await updaterFor(savedConfig.server)]]);
      status.textContent = "Обновления включены. На читалке откройте Плагины → " +
        "Обновить Flibusta и нажмите Update.";
    } catch (error) {
      status.textContent = error.message || "Не удалось включить обновления.";
    } finally {
      busy(false);
    }
  });

  folderButton.addEventListener("click", async () => {
    if (button.disabled) return;
    busy(true);
    try {
      const dest_dir = destination();
      if (!savedConfig.server) throw new Error("Сначала сохраните адрес библиотеки.");
      const config = {...savedConfig, dest_dir};
      await saveFiles([["config.json", config]]);
      useConfig(config);
      status.textContent = "Папка сохранена: " + config.dest_dir + ". Уже скачанные книги остаются на прежнем месте.";
    } catch (error) {
      status.textContent = error.message || "Не удалось сохранить папку.";
    } finally {
      busy(false);
    }
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    busy(true);
    try {
      const dest_dir = destination();
      const raw = serverInput.value.trim();
      let server;
      try {
        server = new URL(raw.includes("://") ? raw : "https://" + raw);
      } catch {
        throw new Error("Проверьте адрес библиотеки из сообщения /web.");
      }
      if (!["http:", "https:"].includes(server.protocol) || server.username || server.password ||
          server.search || server.hash || /[{}]/.test(raw)) {
        throw new Error("Скопируйте адрес библиотеки из /web целиком, без пароля и параметров.");
      }
      const base = server.href.replace(/\/+$/, "");
      status.textContent = "Проверяем библиотеку…";
      await checkLibrary(base);
      if (base !== savedConfig.server) {
        const config = {server: base, dest_dir};
        encode(config);
        const changes = [];
        const existing = await findUpdater();
        if (existing?.isDirectory) {
          await checkUpdates(base);
          const file = root + "/" + existing.name + "/device.json";
          const updater = await readJson(file) || await updaterFor(base);
          changes.push([file, {...updater, browse: {...updater.browse, url: base + "/api/crosspoint/updates"}}]);
        }
        if ((await readJson("token.json"))?.access_token) changes.push(["token.json", {}]);
        changes.push(["config.json", config]);
        await saveFiles(changes);
        useConfig(config);
      }
      await showSession();
    } catch (error) {
      status.textContent = error.message || "Проверьте подключение к Wi-Fi и адрес библиотеки.";
    } finally {
      busy(false);
    }
  });
});
