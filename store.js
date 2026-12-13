/* Слой хранения.

   Три режима:
   1) Облачный (настроен GitHub) — заметки лежат в IndexedDB на устройстве
      и синхронизируются с репозиторием, когда есть сеть. Без интернета
      приложение продолжает работать: правки копятся в очереди.
   2) Локальный — обычные HTTP-запросы к Python-серверу.
   3) Офлайн-устройство — заметки только в браузере, без синхронизации.
*/
(function () {
  "use strict";

  var CFG_KEY = "notes.cloud";
  var DB_NAME = "andesit";
  var DB_VER = 1;
  var STORE = "notes";
  var API = "https://api.github.com";

  var rows = {};          // path -> { path, text, sha, dirty, deleted, updatedAt }
  var loaded = false;
  var loading = null;
  var syncing = false;
  var lastSync = 0;
  var lastError = "";
  var refSha = "";
  var listeners = [];
  var syncTimer = null;
  var dbPromise = null;

  function nativeBridge() {
    return window.AndesitNative || null;
  }

  function cfg() {
    var raw = localStorage.getItem(CFG_KEY);
    if (!raw) {
      var nb = nativeBridge();
      if (nb) {
        try {
          raw = nb.read() || null;
        } catch (e) {
          raw = null;
        }
        if (raw) {
          try {
            localStorage.setItem(CFG_KEY, raw);
          } catch (e) {
            /* localStorage недоступен — читаем каждый раз через мост */
          }
        }
      }
    }
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function isCloud() {
    var c = cfg();
    return !!(c && c.owner && c.repo && c.token);
  }

  /* ---------------- IndexedDB ---------------- */

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "path" });
      };
      req.onsuccess = function () {
        resolve(req.result);
      };
      req.onerror = function () {
        reject(req.error);
      };
    });
    return dbPromise;
  }

  async function idbAll() {
    var db = await openDb();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(STORE, "readonly");
      var req = tx.objectStore(STORE).getAll();
      req.onsuccess = function () {
        resolve(req.result || []);
      };
      req.onerror = function () {
        reject(req.error);
      };
    });
  }

  async function idbPut(row) {
    var db = await openDb();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(row);
      tx.oncomplete = function () {
        resolve();
      };
      tx.onerror = function () {
        reject(tx.error);
      };
    });
  }

  async function idbDelete(path) {
    var db = await openDb();
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(path);
      tx.oncomplete = function () {
        resolve();
      };
      tx.onerror = function () {
        reject(tx.error);
      };
    });
  }

  /* ---------------- вспомогательное ---------------- */

  function b64encode(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function b64decode(b64) {
    var bin = atob((b64 || "").replace(/\n/g, ""));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function splitFront(text) {
    var m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text || "");
    if (!m) return ["", text || ""];
    return [m[0], text.slice(m[0].length)];
  }

  function parseProps(fm) {
    var props = {};
    if (!fm) return props;
    var key = null;
    fm.split(/\r?\n/).slice(1, -1).forEach(function (line) {
      if (!line.trim() || line.trim().charAt(0) === "#") return;
      var item = /^\s*-\s+(.*)$/.exec(line);
      if (item && key) {
        if (!Array.isArray(props[key])) props[key] = [];
        props[key].push(item[1].trim().replace(/^["']|["']$/g, ""));
        return;
      }
      var idx = line.indexOf(":");
      if (idx >= 0) {
        key = line.slice(0, idx).trim();
        var v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
        props[key] = v === "" || v === "[]" ? [] : v;
      }
    });
    return props;
  }

  function renderFront(props) {
    var keys = Object.keys(props || {});
    if (!keys.length) return "";
    var out = ["---"];
    keys.forEach(function (k) {
      var v = props[k];
      if (Array.isArray(v)) {
        if (!v.length) out.push(k + ": []");
        else {
          out.push(k + ":");
          v.forEach(function (item) {
            out.push("  - " + item);
          });
        }
      } else {
        var val = String(v);
        out.push(/[:#\[\]{}"]/.test(val) ? k + ': "' + val + '"' : k + ": " + val);
      }
    });
    out.push("---");
    return out.join("\n") + "\n\n";
  }

  function safeTitle(name) {
    return String(name || "").replace(/[\\/:*?"<>|]/g, "-").replace(/^[.\s]+|[.\s]+$/g, "");
  }

  function parentOf(path) {
    var i = path.lastIndexOf("/");
    return i >= 0 ? path.slice(0, i) : "";
  }

  function titleOf(path) {
    return path.split("/").pop().replace(/\.md$/, "");
  }

  function stamp() {
    var d = new Date();
    function two(n) {
      return n < 10 ? "0" + n : "" + n;
    }
    return d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + "-" + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
  }

  function today() {
    var d = new Date();
    function two(n) {
      return n < 10 ? "0" + n : "" + n;
    }
    return d.getFullYear() + "-" + two(d.getMonth() + 1) + "-" + two(d.getDate());
  }

  function noteRows() {
    return Object.keys(rows)
      .map(function (k) {
        return rows[k];
      })
      .filter(function (r) {
        return /\.md$/.test(r.path) && !r.deleted;
      });
  }

  /* ---------------- строки кэша ---------------- */

  async function setRow(path, patch) {
    var row = Object.assign({ path: path }, rows[path] || {}, patch, { updatedAt: Date.now() });
    rows[path] = row;
    await idbPut(row);
    return row;
  }

  async function dropRow(path) {
    delete rows[path];
    await idbDelete(path);
  }

  /* ---------------- GitHub ---------------- */

  async function gh(url, options) {
    var c = cfg();
    var res = await fetch(url, {
      method: (options && options.method) || "GET",
      headers: {
        Authorization: "Bearer " + c.token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json"
      },
      body: options && options.body ? JSON.stringify(options.body) : undefined
    });
    if (res.status === 401 || res.status === 403) throw new Error("GitHub не принял токен");
    if (res.status === 404) throw new Error("Репозиторий или файл не найден");
    if (res.status === 409 || res.status === 422) throw new Error("Конфликт изменений");
    if (!res.ok) throw new Error("GitHub: " + res.status);
    if (res.status === 204) return null;
    return res.json();
  }

  function repoUrl(suffix) {
    var c = cfg();
    return API + "/repos/" + c.owner + "/" + c.repo + suffix;
  }

  function branch() {
    return (cfg() && cfg().branch) || "main";
  }

  function contentsUrl(path) {
    return repoUrl("/contents/" + path.split("/").map(encodeURIComponent).join("/"));
  }

  async function remoteTree() {
    var data = await gh(repoUrl("/git/trees/" + encodeURIComponent(branch()) + "?recursive=1"));
    var out = [];
    (data.tree || []).forEach(function (node) {
      var p = node.path;
      if (node.type !== "blob") return;
      if (p.split("/").some(function (part) { return part.charAt(0) === "."; })) return;
      if (!/\.md$/.test(p) && !/(^|\/)\.gitkeep$/.test(p)) return;
      out.push({ path: p, sha: node.sha });
    });
    return out;
  }

  async function pullAll(quiet) {
    var tree = await remoteTree();
    var remote = {};
    tree.forEach(function (item) {
      remote[item.path] = item.sha;
    });

    for (var i = 0; i < tree.length; i++) {
      var item = tree[i];
      var row = rows[item.path];
      if (/\.gitkeep$/.test(item.path)) continue;
      if (row && row.sha === item.sha && !row.dirty) continue;
      if (row && row.dirty && row.text !== undefined) continue;
      try {
        var data = await gh(contentsUrl(item.path) + "?ref=" + encodeURIComponent(branch()));
        await setRow(item.path, {
          text: b64decode(data.content),
          sha: data.sha,
          dirty: false,
          deleted: false
        });
      } catch (e) {
        if (!quiet) console.warn("не прочитан", item.path, e);
      }
    }

    Object.keys(rows).forEach(function (path) {
      var row = rows[path];
      if (row.dirty || row.deleted) return;
      if (!remote[path]) {
        delete rows[path];
        idbDelete(path);
      }
    });
    lastSync = Date.now();
  }

  async function pushRow(row) {
    if (row.deleted) {
      if (!row.sha) {
        await dropRow(row.path);
        return;
      }
      await gh(contentsUrl(row.path), {
        method: "DELETE",
        body: { message: "Удалить: " + row.path, sha: row.sha, branch: branch() }
      });
      await dropRow(row.path);
      return;
    }
    if (/\.gitkeep$/.test(row.path) && row.sha && !row.dirty) return;
    var body = {
      message: (row.sha ? "Обновить: " : "Добавить: ") + row.path,
      content: b64encode(row.text || ""),
      branch: branch()
    };
    if (row.sha) body.sha = row.sha;
    var res = await gh(contentsUrl(row.path), { method: "PUT", body: body });
    await setRow(row.path, { sha: res.content.sha, dirty: false });
  }

  async function flush() {
    if (!isCloud() || syncing) return;
    if (!navigator.onLine) return;
    var pending = Object.keys(rows).filter(function (p) {
      return rows[p].dirty;
    });
    if (!pending.length) return;
    syncing = true;
    try {
      for (var i = 0; i < pending.length; i++) {
        var row = rows[pending[i]];
        try {
          await pushRow(row);
        } catch (e) {
          lastError = e.message || "не удалось отправить изменения";
          if (String(e.message).indexOf("Конфликт") >= 0) {
            try {
              var data = await gh(contentsUrl(row.path) + "?ref=" + encodeURIComponent(branch()));
              await setRow(row.path, { text: b64decode(data.content), sha: data.sha, dirty: false });
            } catch (e2) {
              /* оставляем как есть */
            }
          }
        }
      }
      lastSync = Date.now();
    } finally {
      syncing = false;
    }
  }

  function scheduleSync(delay) {    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () {
      if (!isCloud()) return;
      flush();
    }, delay == null ? 1500 : delay);
  }

  function notify() {
    listeners.forEach(function (fn) {
      try {
        fn();
      } catch (e) {
        /* сбой слушателя не должен ломать синхронизацию */
      }
    });
  }

  async function remoteRef() {
    var data = await gh(repoUrl("/git/ref/heads/" + encodeURIComponent(branch())));
    return (data && data.object && data.object.sha) || "";
  }

  async function checkRemote() {
    if (!isCloud() || !navigator.onLine) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    try {
      var sha = await remoteRef();
      if (!refSha) {
        refSha = sha;
        return;
      }
      if (sha && sha !== refSha) {
        refSha = sha;
        await pullAll(true);
        lastError = "";
        notify();
      }
    } catch (e) {
      lastError = e.message || "не удалось проверить изменения";
    }
  }

  async function ensureLoaded() {
    if (loaded) return;
    if (loading) return loading;
    loading = (async function () {
      var stored = [];
      try {
        stored = await idbAll();
      } catch (e) {
        stored = [];
      }
      stored.forEach(function (row) {
        rows[row.path] = row;
      });
      loaded = true;
      if (isCloud()) {
        remoteRef()
          .then(function (sha) {
            refSha = sha;
          })
          .catch(function () {});
        if (!stored.length) {
          try {
            await pullAll(false);
            lastError = "";
          } catch (e) {
            lastError = e.message || "не удалось прочитать репозиторий";
          }
        } else {
          pullAll(true)
            .then(function () {
              lastError = "";
              return flush();
            })
            .catch(function (e) {
              lastError = e.message || "не удалось синхронизировать";
            });
        }
      }
    })();
    return loading;
  }

  /* ---------------- сборка ответов ---------------- */

  function folderSet() {
    var set = {};
    noteRows().forEach(function (row) {
      var parts = row.path.split("/");
      for (var i = 1; i < parts.length; i++) set[parts.slice(0, i).join("/")] = true;
    });
    Object.keys(rows).forEach(function (path) {
      if (!/\.gitkeep$/.test(path)) return;
      var parts = path.split("/");
      for (var i = 1; i < parts.length; i++) set[parts.slice(0, i).join("/")] = true;
    });
    return set;
  }

  function buildBootstrap() {
    var notes = noteRows().map(function (row) {
      var props = parseProps(splitFront(row.text || "")[0]);
      var tags = props.tags || [];
      if (typeof tags === "string") tags = [tags];
      return {
        path: row.path,
        dir: parentOf(row.path),
        title: titleOf(row.path),
        number: props.number !== undefined && props.number !== "" ? parseInt(props.number, 10) || null : null,
        date: props.date || "",
        status: props.status || "",
        tags: tags
      };
    });
    notes.sort(function (a, b) {
      if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
      return a.title.localeCompare(b.title, "ru");
    });
    var counts = {};
    notes.forEach(function (n) {
      (n.tags || []).forEach(function (t) {
        counts[t] = (counts[t] || 0) + 1;
      });
    });
    var tags = Object.keys(counts)
      .map(function (k) {
        return { name: k, count: counts[k] };
      })
      .sort(function (a, b) {
        return b.count - a.count || a.name.localeCompare(b.name, "ru");
      });
    var c = cfg() || {};
    return {
      vault: c.owner ? c.owner + "/" + c.repo : "на устройстве",
      notes: notes,
      tags: tags,
      folders: Object.keys(folderSet()).sort()
    };
  }

  function search(q) {
    var needle = q.toLowerCase();
    var out = [];
    noteRows().forEach(function (row) {
      var text = row.text || "";
      var hay = text.toLowerCase();
      var pos = hay.indexOf(needle);
      var score = 0;
      var snippet = "";
      if (titleOf(row.path).toLowerCase().indexOf(needle) >= 0) score += 10;
      if (pos >= 0) {
        score += 3;
        snippet = text.slice(Math.max(0, pos - 60), pos + 90).split(/\s+/).join(" ");
      }
      if (row.path.toLowerCase().indexOf(needle) >= 0) score += 2;
      if (!score) return;
      out.push({
        path: row.path,
        title: titleOf(row.path),
        dir: parentOf(row.path),
        tags: [],
        number: null,
        score: score,
        snippet: snippet
      });
    });
    out.sort(function (a, b) {
      return b.score - a.score;
    });
    return out.slice(0, 60);
  }

  async function saveNote(path, text) {
    await ensureLoaded();
    var row = rows[path] || { path: path };
    await setRow(path, { text: text, sha: row.sha || null, dirty: true, deleted: false });
    scheduleSync(400);
    return { ok: true };
  }

  async function createNote(dir, title) {
    await ensureLoaded();
    var name = safeTitle(title) || "Новая заметка";
    var base = (dir ? dir + "/" : "") + name;
    var target = base + ".md";
    var n = 2;
    while (rows[target]) {
      target = base + " " + n + ".md";
      n++;
    }
    var props = { date: today(), tags: [] };
    if (dir.split("/")[0] === "Собеседование") {
      var nums = noteRows()
        .map(function (r) {
          return parseInt(parseProps(splitFront(r.text || "")[0]).number, 10);
        })
        .filter(function (v) {
          return !isNaN(v);
        });
      props = {
        number: nums.length ? Math.max.apply(null, nums) + 1 : 1,
        topic: dir,
        date: today(),
        status: "черновик",
        tags: []
      };
    }
    await setRow(target, { text: renderFront(props) + "## Вопрос\n\n\n", sha: null, dirty: true, deleted: false });
    scheduleSync(400);
    return { ok: true, path: target };
  }

  async function renameNote(oldPath, title) {
    await ensureLoaded();
    var clean = safeTitle(title);
    if (!clean) throw new Error("пустое имя");
    var newPath = (parentOf(oldPath) ? parentOf(oldPath) + "/" : "") + clean + ".md";
    if (rows[newPath] && newPath !== oldPath) throw new Error("такая заметка уже есть");
    var row = rows[oldPath];
    if (!row) throw new Error("заметка не найдена");
    await setRow(newPath, { text: row.text, sha: null, dirty: true, deleted: false });
    if (row.sha) await setRow(oldPath, { sha: row.sha, dirty: true, deleted: true });
    else await dropRow(oldPath);
    scheduleSync(400);
    return { ok: true, path: newPath };
  }

  async function moveNote(from, dir) {
    await ensureLoaded();
    var to = (dir ? dir + "/" : "") + from.split("/").pop();
    if (to === from) return { ok: true, path: from };
    if (rows[to]) throw new Error("в папке уже есть заметка с таким именем");
    var row = rows[from];
    if (!row) throw new Error("заметка не найдена");
    await setRow(to, { text: row.text, sha: null, dirty: true, deleted: false });
    if (row.sha) await setRow(from, { sha: row.sha, dirty: true, deleted: true });
    else await dropRow(from);
    scheduleSync(400);
    return { ok: true, path: to };
  }

  async function trashNote(path) {
    await ensureLoaded();
    var row = rows[path];
    if (!row) throw new Error("заметка не найдена");
    var trashPath = ".trash/" + stamp() + " — " + path.split("/").pop();
    await setRow(trashPath, { text: row.text, sha: null, dirty: true, deleted: false });
    if (row.sha) await setRow(path, { sha: row.sha, dirty: true, deleted: true });
    else await dropRow(path);
    scheduleSync(400);
    return { ok: true, path: trashPath };
  }

  async function createFolder(parent, name) {
    await ensureLoaded();
    var clean = safeTitle(name);
    if (!clean) throw new Error("пустое имя папки");
    var folderPath = (parent ? parent + "/" : "") + clean;
    if (folderSet()[folderPath]) throw new Error("папка уже есть");
    await setRow(folderPath + "/.gitkeep", { text: "", sha: null, dirty: true, deleted: false });
    scheduleSync(400);
    return { ok: true, dir: folderPath };
  }

  async function renameFolder(dir, name) {
    await ensureLoaded();
    var clean = safeTitle(name);
    if (!clean) throw new Error("пустое имя");
    var newDir = (parentOf(dir) ? parentOf(dir) + "/" : "") + clean;
    var under = Object.keys(rows).filter(function (p) {
      return p.indexOf(dir + "/") === 0;
    });
    for (var i = 0; i < under.length; i++) {
      var rel = under[i].slice(dir.length + 1);
      var row = rows[under[i]];
      await setRow(newDir + "/" + rel, { text: row.text, sha: null, dirty: true, deleted: false });
      if (row.sha) await setRow(under[i], { sha: row.sha, dirty: true, deleted: true });
      else await dropRow(under[i]);
    }
    scheduleSync(400);
    return { ok: true, dir: newDir };
  }

  async function trashFolder(dir) {
    await ensureLoaded();
    if (!dir) throw new Error("эту папку удалить нельзя");
    var under = Object.keys(rows).filter(function (p) {
      return p.indexOf(dir + "/") === 0;
    });
    var base = ".trash/" + stamp() + " — " + dir.split("/").pop();
    for (var i = 0; i < under.length; i++) {
      var rel = under[i].slice(dir.length + 1);
      var row = rows[under[i]];
      await setRow(base + "/" + rel, { text: row.text, sha: null, dirty: true, deleted: false });
      if (row.sha) await setRow(under[i], { sha: row.sha, dirty: true, deleted: true });
      else await dropRow(under[i]);
    }
    scheduleSync(400);
    return { ok: true, path: base };
  }

  /* ---------------- маршрутизация ---------------- */

  async function cloudRequest(url, options) {
    var parsed = new URL(url, location.origin);
    var path = parsed.pathname;
    var params = parsed.searchParams;
    var body = options && options.body ? JSON.parse(options.body) : {};
    await ensureLoaded();

    if (path === "/api/bootstrap") return buildBootstrap();
    if (path === "/api/note") {
      var notePath = params.get("path");
      var row = rows[notePath];
      if (!row) throw new Error("нет такой заметки");
      return {
        path: notePath,
        title: titleOf(notePath),
        body: splitFront(row.text || "")[1],
        props: parseProps(splitFront(row.text || "")[0])
      };
    }
    if (path === "/api/search") return { results: search((params.get("q") || "").trim()) };
    if (path === "/api/save") return saveNote(body.path, body.body);
    if (path === "/api/create") return createNote(body.dir || "", body.title);
    if (path === "/api/rename") return renameNote(body.path, body.title);
    if (path === "/api/note/move") return moveNote(body.path, body.dir || "");
    if (path === "/api/trash") return trashNote(body.path);
    if (path === "/api/folder/create") return createFolder(body.parent || "", body.name);
    if (path === "/api/folder/rename") return renameFolder(body.dir, body.name);
    if (path === "/api/folder/trash") return trashFolder(body.dir);
    if (path === "/api/reveal" || path === "/api/config") return { ok: true };
    if (path === "/api/sync") {
      await flush();
      return { ok: true, pending: pendingCount() };
    }
    throw new Error("Неизвестный запрос: " + path);
  }

  function pendingCount() {
    return Object.keys(rows).filter(function (p) {
      return rows[p].dirty;
    }).length;
  }

  async function localRequest(url, options) {
    var res = await fetch(url, options);
    var data = null;
    try {
      data = await res.json();
    } catch (e) {
      data = null;
    }
    if (!res.ok) throw new Error((data && data.error) || "Ошибка " + res.status);
    return data;
  }

  window.Store = {
    isCloud: isCloud,
    config: cfg,
    configure: function (owner, repo, branchName, token) {
      localStorage.setItem(
        CFG_KEY,
        JSON.stringify({
          owner: String(owner).trim(),
          repo: String(repo).trim(),
          branch: String(branchName || "main").trim() || "main",
          token: String(token).trim()
        })
      );
      var nb = nativeBridge();
      if (nb) {
        try {
          nb.write(localStorage.getItem(CFG_KEY));
        } catch (e) {
          /* мост недоступен */
        }
      }
      loaded = false;
      loading = null;
      rows = {};
    },
    disable: function () {
      localStorage.removeItem(CFG_KEY);
      var nb = nativeBridge();
      if (nb) {
        try {
          nb.clear();
        } catch (e) {
          /* мост недоступен */
        }
      }
      loaded = false;
      loading = null;
      rows = {};
    },
    sync: function () {
      return flush();
    },
    onChange: function (fn) {
      if (typeof fn === "function") listeners.push(fn);
    },
    checkNow: function () {
      return checkRemote();
    },
    state: function () {
      return {
        cloud: isCloud(),
        online: navigator.onLine,
        pending: pendingCount(),
        syncing: syncing,
        lastSync: lastSync,
        error: lastError
      };
    },
    request: function (url, options) {
      if (isCloud()) return cloudRequest(url, options);
      return localRequest(url, options);
    }
  };

  window.addEventListener("online", function () {
    if (isCloud()) flush();
  });
  setInterval(function () {
    if (isCloud() && pendingCount() && navigator.onLine) flush();
  }, 30000);

  setInterval(checkRemote, 20000);

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") checkRemote();
  });
})();
