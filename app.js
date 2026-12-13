(function () {
  "use strict";

  var state = {
    notes: [],
    folders: [],
    tags: [],
    vault: "",
    current: null,
    props: {},
    dirty: false,
    view: localStorage.getItem("notes.view.v3") || "edit",
    filterTag: null,
    query: "",
    saveTimer: null,
    previewTimer: null,
    dragPath: null
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escAttr(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function escRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  async function request(url, options) {
    if (window.Store) return window.Store.request(url, options);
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

  function apiGet(path) {
    return request(path);
  }

  function apiPost(path, body) {
    return request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {})
    });
  }

  function setStatus(text, tone) {
    var node = $("status");
    if (!node) return;
    node.textContent = text;
    node.className = "status" + (tone ? " " + tone : "");
    clearTimeout(setStatus.timer);
    if (text) {
      setStatus.timer = setTimeout(function () {
        node.textContent = "";
      }, tone === "warn" ? 8000 : 3500);
    }
  }

  function updateCounts() {
    var text = $("editor").value || "";
    var words = text.trim() ? text.trim().split(/\s+/).length : 0;
    var wordsNode = $("sb-words");
    var charsNode = $("sb-chars");
    if (wordsNode) wordsNode.textContent = "слов: " + words;
    if (charsNode) charsNode.textContent = "символов: " + text.length;
    updateSyncState();
  }

  function updateSyncState() {
    var node = $("sb-layer");
    if (!node || !window.Store) return;
    if (!window.Store.isCloud()) {
      node.textContent = "локально";
      node.title = "Облачный режим не включён";
      return;
    }
    var s = window.Store.state();
    if (s.error) {
      node.textContent = "ошибка синхронизации";
      node.title = s.error;
      return;
    }
    node.title = "Синхронизация с GitHub";
    if (!s.online) {
      node.textContent = s.pending ? "офлайн · " + s.pending + " в очереди" : "офлайн";
    } else if (s.pending) {
      node.textContent = "синхронизация · " + s.pending;
    } else {
      var t = s.lastSync ? new Date(s.lastSync).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }) : "";
      node.textContent = "GitHub" + (t ? " · " + t : "");
    }
  }

  /* ---------------- дерево ---------------- */

  function openMap() {
    try {
      return JSON.parse(localStorage.getItem("notes.tree") || "{}");
    } catch (e) {
      return {};
    }
  }

  function isOpen(dir) {
    var map = openMap();
    return dir in map ? !!map[dir] : false;
  }

  function setOpen(dir, value) {
    var map = openMap();
    map[dir] = value;
    localStorage.setItem("notes.tree", JSON.stringify(map));
  }

  function buildIndex(notes) {
    var byDir = {};
    function ensure(d) {
      if (!byDir[d]) byDir[d] = { folders: [], notes: [] };
      return byDir[d];
    }
    ensure("");
    state.folders.forEach(function (d) {
      ensure(d);
    });
    state.folders.forEach(function (d) {
      var parent = d.indexOf("/") >= 0 ? d.slice(0, d.lastIndexOf("/")) : "";
      ensure(parent).folders.push(d);
    });
    notes.forEach(function (n) {
      ensure(n.dir || "").notes.push(n);
    });
    Object.keys(byDir).forEach(function (d) {
      byDir[d].folders.sort(function (a, b) {
        return a.split("/").pop().localeCompare(b.split("/").pop(), "ru", { numeric: true });
      });
      byDir[d].notes.sort(function (a, b) {
        if (a.number !== null && b.number !== null && a.number !== b.number) return a.number - b.number;
        if (a.number !== null && b.number === null) return -1;
        if (a.number === null && b.number !== null) return 1;
        return a.title.localeCompare(b.title, "ru", { numeric: true });
      });
    });
    return byDir;
  }

  function renderNoteRow(n, depth) {
    return (
      '<div class="row note-row' +
      (n.path === state.current ? " active" : "") +
      '" data-path="' +
      escAttr(n.path) +
      '" draggable="true" style="--depth:' +
      depth +
      '">' +
      '<span class="label">' +
      escAttr(n.title) +
      "</span>" +
      (n.number !== null ? '<span class="badge">' + n.number + "</span>" : "") +
      '<button class="dots" data-act="menu" title="Действия">⋯</button></div>'
    );
  }

  function renderFolderNode(dir, depth, byDir, counter) {
    var node = byDir[dir];
    if (!node) return "";
    var name = dir.split("/").pop();
    var total = countAll(dir, byDir);
    if (state.filterTag && total === 0) return "";
    var open = isOpen(dir);
    var html =
      '<div class="node folder' +
      (open ? " open" : "") +
      '" data-dir="' +
      escAttr(dir) +
      '">' +
      '<div class="row folder-row" data-dir="' +
      escAttr(dir) +
      '" style="--depth:' +
      depth +
      '">' +
      '<button class="twisty" data-act="toggle">▸</button>' +
      '<span class="label">' +
      escAttr(name) +
      "</span>" +
      '<span class="count">' +
      total +
      "</span>" +
      '<button class="dots" data-act="menu" title="Действия">⋯</button></div>' +
      '<div class="children">';
    node.folders.forEach(function (sub) {
      html += renderFolderNode(sub, depth + 1, byDir, counter);
    });
    node.notes.forEach(function (n) {
      counter.count++;
      html += renderNoteRow(n, depth + 1);
    });
    html += "</div></div>";
    return html;
  }

  function countAll(dir, byDir) {
    var node = byDir[dir];
    if (!node) return 0;
    var total = node.notes.length;
    node.folders.forEach(function (sub) {
      total += countAll(sub, byDir);
    });
    return total;
  }

  function renderTree(list) {
    var notes = list || state.notes;
    if (state.filterTag) {
      notes = notes.filter(function (n) {
        return (n.tags || []).indexOf(state.filterTag) >= 0;
      });
    }
    var byDir = buildIndex(notes);
    var html = "";
    var counter = { count: 0 };
    byDir[""].folders.forEach(function (dir) {
      html += renderFolderNode(dir, 0, byDir, counter);
    });
    byDir[""].notes.forEach(function (n) {
      html += renderNoteRow(n, 0);
    });
    if (!html) {
      html = '<p class="empty-hint">' + (state.notes.length ? "Ничего не найдено" : "Пока нет заметок") + "</p>";
    }
    $("tree").innerHTML = html;
    var openCount = $("tree").querySelectorAll(".node.folder.open").length;
    if (state.query && openCount === 0) {
      Array.prototype.forEach.call($("tree").querySelectorAll(".node.folder"), function (n) {
        n.classList.add("open");
      });
    }
  }

  function toggleFolder(dir) {
    var node = $("tree").querySelector('.node.folder[data-dir="' + cssEscape(dir) + '"]');
    var value = !isOpen(dir);
    setOpen(dir, value);
    if (node) node.classList.toggle("open", value);
  }

  function cssEscape(value) {
    return String(value).replace(/["\\]/g, "\\$&");
  }

  function tagsPanelOpen() {
    return localStorage.getItem("notes.tags") === "1";
  }

  function applyTagsPanel() {
    var open = tagsPanelOpen();
    var btn = $("btn-tags");
    $("tags").hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.textContent = open ? "Скрыть теги" : "Теги";
  }

  function setTagsPanel(open) {
    localStorage.setItem("notes.tags", open ? "1" : "0");
    applyTagsPanel();
  }

  function renderTags() {
    var box = $("tags");
    var html = "";
    state.tags.forEach(function (t) {
      html +=
        '<button class="tag-chip' +
        (state.filterTag === t.name ? " active" : "") +
        '" data-tag="' +
        escAttr(t.name) +
        '">#' +
        escAttr(t.name) +
        ' <span class="tag-count">' +
        t.count +
        "</span></button>";
    });
    box.innerHTML = html;

    var filterBtn = $("tag-filter");
    if (state.filterTag) {
      filterBtn.hidden = false;
      filterBtn.textContent = "#" + state.filterTag + " ×";
      filterBtn.title = "Сбросить фильтр";
    } else {
      filterBtn.hidden = true;
    }

    Array.prototype.forEach.call(box.querySelectorAll(".tag-chip"), function (btn) {
      btn.addEventListener("click", function () {
        var tag = btn.getAttribute("data-tag");
        state.filterTag = state.filterTag === tag ? null : tag;
        renderTags();
        renderTree();
      });
    });
  }

  /* ---------------- поиск ---------------- */

  function renderSearchResults(q, items) {
    if (!items.length) {
      $("tree").innerHTML = '<p class="empty-hint">По запросу «' + escAttr(q) + '» ничего нет</p>';
      return;
    }
    var html = '<p class="search-count">Найдено: ' + items.length + "</p>";
    items.forEach(function (n) {
      var snippet = n.snippet
        ? escAttr(n.snippet).replace(new RegExp(escRe(escAttr(q)), "gi"), function (m) {
            return "<mark>" + m + "</mark>";
          })
        : "";
      html +=
        '<div class="row note-row search-item" data-path="' +
        escAttr(n.path) +
        '"><span class="label">' +
        escAttr(n.title) +
        '</span><span class="note-dir">' +
        escAttr(n.dir || "") +
        "</span>" +
        (snippet ? '<span class="snippet">' + snippet + "</span>" : "") +
        "</div>";
    });
    $("tree").innerHTML = html;
  }

  var searchTimer = null;

  function onSearch() {
    var q = $("search").value.trim();
    state.query = q;
    clearTimeout(searchTimer);
    if (q.length < 2) {
      renderTree();
      return;
    }
    searchTimer = setTimeout(async function () {
      try {
        var data = await apiGet("/api/search?q=" + encodeURIComponent(q));
        renderSearchResults(q, data.results);
      } catch (e) {
        setStatus(e.message, "warn");
      }
    }, 180);
  }

  /* ---------------- контекстное меню ---------------- */

  function closeMenu() {
    var m = $("ctxmenu");
    if (m) m.remove();
  }

  function openMenu(items, x, y) {
    closeMenu();
    var menu = document.createElement("div");
    menu.id = "ctxmenu";
    menu.className = "ctxmenu";
    items.forEach(function (it) {
      if (it.sep) {
        var sep = document.createElement("div");
        sep.className = "sep";
        menu.appendChild(sep);
        return;
      }
      var b = document.createElement("button");
      b.className = "ctx-item" + (it.danger ? " danger" : "");
      b.textContent = it.label;
      b.addEventListener("click", function () {
        closeMenu();
        it.run();
      });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    var rect = menu.getBoundingClientRect();
    var left = Math.min(x, window.innerWidth - rect.width - 8);
    var top = Math.min(y, window.innerHeight - rect.height - 8);
    menu.style.left = Math.max(8, left) + "px";
    menu.style.top = Math.max(8, top) + "px";
  }

  /* ---------------- заметка ---------------- */

  function propsHtml() {
    var p = state.props || {};
    var parts = [];
    if (p.number) parts.push('<span class="prop">№ ' + escAttr(p.number) + "</span>");
    if (p.topic) parts.push('<span class="prop">' + escAttr(p.topic) + "</span>");
    if (p.date) parts.push('<span class="prop">' + escAttr(p.date) + "</span>");
    if (p.status) parts.push('<span class="prop prop-status">' + escAttr(p.status) + "</span>");
    (p.tags || []).forEach(function (t) {
      parts.push('<button class="prop prop-tag" data-tag="' + escAttr(t) + '">#' + escAttr(t) + "</button>");
    });
    return parts.length ? '<div class="props">' + parts.join("") + "</div>" : "";
  }

  var graphCache = null;

  async function ensureGraph(force) {
    if (graphCache && !force) return graphCache;
    try {
      graphCache = await apiGet("/api/graph");
    } catch (e) {
      graphCache = { nodes: [], links: [] };
    }
    return graphCache;
  }

  async function updateBacklinks() {
    var preview = $("preview");
    if (!preview) return;
    var host = document.getElementById("backlinks");
    if (!host) {
      host = document.createElement("div");
      host.id = "backlinks";
      preview.appendChild(host);
    }
    if (!state.current) {
      host.innerHTML = "";
      return;
    }
    var graph = await ensureGraph();
    var titles = {};
    (graph.nodes || []).forEach(function (n) {
      titles[n.path] = n.title;
    });
    var items = (graph.links || [])
      .filter(function (l) {
        return l.target === state.current;
      })
      .map(function (l) {
        return { path: l.source, title: titles[l.source] || l.source };
      });
    if (!items.length) {
      host.innerHTML = "";
      return;
    }
    var html = '<h3 class="backlinks-title">Ссылки сюда · ' + items.length + "</h3>";
    items.forEach(function (it) {
      html += '<button class="backlink" data-path="' + escAttr(it.path) + '">' + escAttr(it.title) + "</button>";
    });
    host.innerHTML = html;
    Array.prototype.forEach.call(host.querySelectorAll(".backlink"), function (btn) {
      btn.addEventListener("click", function () {
        openNote(btn.getAttribute("data-path"));
      });
    });
  }

  function renderPreview() {
    var box = $("preview");
    var html = propsHtml() + window.renderMarkdown($("editor").value);
    box.innerHTML = html || '<p class="empty-hint">Пустая заметка.</p>';
    updateBacklinks();
    Array.prototype.forEach.call(box.querySelectorAll(".prop-tag"), function (btn) {
      btn.addEventListener("click", function () {
        state.filterTag = btn.getAttribute("data-tag");
        renderTags();
        renderTree();
      });
    });
    Array.prototype.forEach.call(box.querySelectorAll(".wikilink"), function (a) {
      a.addEventListener("click", function (ev) {
        ev.preventDefault();
        var target = a.getAttribute("data-target").trim();
        var found =
          state.notes.filter(function (n) {
            return n.title === target;
          })[0] ||
          state.notes.filter(function (n) {
            return n.title.toLowerCase().indexOf(target.toLowerCase()) >= 0;
          })[0];
        if (found) openNote(found.path);
        else setStatus("Ссылка не найдена: " + target, "warn");
      });
    });
  }

  function schedulePreview() {
    clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(renderPreview, 350);
  }

  async function openNote(path) {
    if (!path) return;
    if (state.dirty) await saveNow();
    try {
      var data = await apiGet("/api/note?path=" + encodeURIComponent(path));
      state.current = data.path;
      state.props = data.props || {};
      state.dirty = false;
      localStorage.setItem("notes.last", data.path);
      $("editor").value = data.body;
      $("crumb").textContent = data.title;
      $("crumb").title = data.path;
      document.title = data.title + " — Andesit";
      renderPreview();
      updateCounts();
      renderTree();
      $("empty").classList.add("hidden");
      $("workspace").classList.remove("hidden");
      applyLayout();
      setStatus("открыто");
      if (window.innerWidth < 860) closeSidebar();
    } catch (e) {
      setStatus(e.message, "warn");
    }
  }

  async function saveNow() {
    if (!state.current) return;
    clearTimeout(state.saveTimer);
    try {
      await apiPost("/api/save", { path: state.current, body: $("editor").value });
      state.dirty = false;
      graphCache = null;
      setStatus("сохранено в " + new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" }));
      if (state.view === "preview") renderPreview();
    } catch (e) {
      setStatus("не сохранено: " + e.message, "warn");
    }
  }

  function onEdit() {
    state.dirty = true;
    setStatus("есть изменения");
    updateCounts();
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(saveNow, 900);
    schedulePreview();
  }

  /* ---------------- подсветка редактора ---------------- */

  var HL_COLORS = { red: 1, orange: 1, yellow: 1, green: 1, blue: 1, purple: 1, gray: 1 };

  function hlEsc(s) {
    return String(s).replace(/[&<>]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c];
    });
  }

  function hlInline(text) {
    var s = hlEsc(text);
    s = s.replace(/`([^`]+)`/g, '<span class="hl-code">`$1`</span>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<span class="hl-b">**$1**</span>');
    s = s.replace(/__([^_]+)__/g, '<span class="hl-b">__$1__</span>');
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<span class="hl-i">*$2*</span>');
    s = s.replace(/(^|[\s(])_([^_\n]+)_/g, '$1<span class="hl-i">_$2_</span>');
    s = s.replace(/~~([^~]+)~~/g, '<span class="hl-s">~~$1~~</span>');
    s = s.replace(/==([^=\n]+)==/g, '<span class="hl-mark">==$1==</span>');
    s = s.replace(/\{(\w+):([^}\n]*)\}/g, function (m, name, body) {
      return HL_COLORS[name] ? '<span class="hl-' + name + '">' + body + "</span>" : m;
    });
    s = s.replace(/\[\[([^\]\n]+)\]\]/g, '<span class="hl-link">[[$1]]</span>');
    return s;
  }

  function hlLine(line) {
    var h = line.match(/^(#{1,6})(\s+)([\s\S]*)$/);
    if (h) return '<span class="hl-h">' + h[1] + "</span>" + h[2] + hlInline(h[3]);
    var call = line.match(/^(\s*>\s*)(\[![^\]]+\])([\s\S]*)$/);
    if (call) {
      return '<span class="hl-marker">' + call[1] + "</span>" + '<span class="hl-b">' + hlEsc(call[2]) + "</span>" + hlInline(call[3]);
    }
    var q = line.match(/^(\s*>\s?)([\s\S]*)$/);
    if (q) return '<span class="hl-marker">' + q[1] + "</span>" + hlInline(q[2]);
    var li = line.match(/^(\s*)([-*+]|\d+\.)(\s+)/);
    if (li) return li[1] + '<span class="hl-marker">' + li[2] + "</span>" + li[3] + hlInline(line.slice(li[0].length));
    return hlInline(line);
  }

  function highlightEditor() {
    var hl = $("hl");
    if (!hl) return;
    var value = $("editor").value || "";
    var html = value.split("\n").map(hlLine).join("\n");
    hl.innerHTML = html + "\n";
    hl.scrollTop = $("editor").scrollTop;
    hl.scrollLeft = $("editor").scrollLeft;
  }

  /* ---------------- граф связей ---------------- */

  var graphNodes = [];
  var graphLinks = [];

  function layoutForce(nodes, links, w, h) {
    var count = nodes.length;
    var index = {};
    nodes.forEach(function (n, i) {
      index[n.path] = i;
      var a = (i / Math.max(1, count)) * Math.PI * 2;
      var r = Math.min(w, h) * 0.33;
      n.x = w / 2 + Math.cos(a) * r;
      n.y = h / 2 + Math.sin(a) * r;
      n.vx = 0;
      n.vy = 0;
      n.deg = 0;
    });
    links.forEach(function (l) {
      if (index[l.source] == null || index[l.target] == null) return;
      nodes[index[l.source]].deg++;
      nodes[index[l.target]].deg++;
    });

    for (var step = 0; step < 220; step++) {
      for (var i = 0; i < count; i++) {
        for (var j = i + 1; j < count; j++) {
          var a = nodes[i];
          var b = nodes[j];
          var dx = a.x - b.x;
          var dy = a.y - b.y;
          var d2 = dx * dx + dy * dy || 0.01;
          var d = Math.sqrt(d2);
          var force = 1400 / d2;
          a.vx += (dx / d) * force;
          a.vy += (dy / d) * force;
          b.vx -= (dx / d) * force;
          b.vy -= (dy / d) * force;
        }
      }
      links.forEach(function (l) {
        var a = nodes[index[l.source]];
        var b = nodes[index[l.target]];
        if (!a || !b) return;
        var dx = b.x - a.x;
        var dy = b.y - a.y;
        var d = Math.sqrt(dx * dx + dy * dy) || 0.01;
        var force = (d - 110) * 0.015;
        a.vx += (dx / d) * force;
        a.vy += (dy / d) * force;
        b.vx -= (dx / d) * force;
        b.vy -= (dy / d) * force;
      });
      nodes.forEach(function (n) {
        n.vx += (w / 2 - n.x) * 0.004;
        n.vy += (h / 2 - n.y) * 0.004;
        n.x += Math.max(-14, Math.min(14, n.vx));
        n.y += Math.max(-14, Math.min(14, n.vy));
        n.vx *= 0.8;
        n.vy *= 0.8;
        n.x = Math.max(24, Math.min(w - 24, n.x));
        n.y = Math.max(24, Math.min(h - 24, n.y));
      });
    }
  }

  function drawGraph() {
    var canvas = $("graph-canvas");
    if (!canvas) return;
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth || window.innerWidth;
    var h = canvas.clientHeight || window.innerHeight - 60;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var index = {};
    graphNodes.forEach(function (n, i) {
      index[n.path] = i;
    });

    ctx.strokeStyle = "rgba(150, 160, 200, 0.22)";
    ctx.lineWidth = 1;
    graphLinks.forEach(function (l) {
      var a = graphNodes[index[l.source]];
      var b = graphNodes[index[l.target]];
      if (!a || !b) return;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    });

    graphNodes.forEach(function (n) {
      var r = 5 + Math.min(9, (n.deg || 0) * 1.5);
      ctx.beginPath();
      ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      ctx.fillStyle = n.path === state.current ? "#b794ff" : "rgba(125, 140, 255, 0.72)";
      ctx.fill();
      if (n.path === state.current) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.stroke();
        ctx.lineWidth = 1;
      }
    });

    ctx.fillStyle = "rgba(220, 226, 240, 0.72)";
    ctx.font = "11px system-ui, -apple-system, Segoe UI, sans-serif";
    graphNodes.forEach(function (n) {
      if (!n.deg) return;
      var label = n.title.length > 30 ? n.title.slice(0, 28) + "…" : n.title;
      var toLeft = n.x + 9 + ctx.measureText(label).width > w - 6;
      ctx.textAlign = toLeft ? "right" : "left";
      ctx.fillText(label, toLeft ? n.x - 9 : n.x + 9, n.y + 3);
    });
    ctx.textAlign = "left";
  }

  async function openGraph() {
    $("graph-modal").classList.remove("hidden");
    var graph = await ensureGraph(true);
    graphNodes = (graph.nodes || []).map(function (n) {
      return { path: n.path, title: n.title, deg: 0, x: 0, y: 0, vx: 0, vy: 0 };
    });
    graphLinks = (graph.links || []).filter(function (l) {
      return l.source && l.target;
    });
    await new Promise(function (resolve) {
      requestAnimationFrame(function () {
        requestAnimationFrame(resolve);
      });
    });
    var rect = $("graph-canvas").getBoundingClientRect();
    var boxW = rect.width || window.innerWidth;
    var boxH = rect.height || 500;
    layoutForce(graphNodes, graphLinks, boxW, boxH);

    if (graphNodes.length) {
      var minX = Infinity;
      var maxX = -Infinity;
      var minY = Infinity;
      var maxY = -Infinity;
      graphNodes.forEach(function (n) {
        minX = Math.min(minX, n.x);
        maxX = Math.max(maxX, n.x);
        minY = Math.min(minY, n.y);
        maxY = Math.max(maxY, n.y);
      });
      var spanX = Math.max(1, maxX - minX);
      var spanY = Math.max(1, maxY - minY);
      var padX = 70;
      var padY = 50;
      var scale = Math.min((boxW - padX * 2) / spanX, (boxH - padY * 2) / spanY, 2.5);
      if (!isFinite(scale) || scale <= 0) scale = 1;
      graphNodes.forEach(function (n) {
        n.x = padX + (n.x - minX) * scale + (boxW - padX * 2 - spanX * scale) / 2;
        n.y = padY + (n.y - minY) * scale + (boxH - padY * 2 - spanY * scale) / 2;
      });
    }

    drawGraph();
  }

  function closeGraph() {
    $("graph-modal").classList.add("hidden");
  }

  /* ---------------- вид ---------------- */

  function applyLayout() {
    var preview = state.view === "preview";
    $("workspace").classList.remove("split");
    $("preview").classList.toggle("hidden", !preview);
    document.querySelector(".editor-wrap").classList.toggle("hidden", preview);
    $("editor").classList.remove("hidden");
    $("toolbar").classList.toggle("hidden", preview || !state.current);
    $("btn-view").classList.toggle("active", preview);
    $("btn-view").title = preview ? "Редактировать" : "Просмотр";
    if (preview) renderPreview();
  }

  function toggleView() {
    state.view = state.view === "preview" ? "edit" : "preview";
    localStorage.setItem("notes.view.v3", state.view);
    applyLayout();
  }

  function showEmpty() {
    state.current = null;
    state.props = {};
    $("editor").value = "";
    $("crumb").textContent = "";
    document.title = "Andesit";
    $("empty").classList.remove("hidden");
    $("workspace").classList.add("hidden");
    $("toolbar").classList.add("hidden");
    localStorage.removeItem("notes.last");
    updateCounts();
  }

  function openSidebar() {
    document.body.classList.add("sidebar-open");
  }

  function closeSidebar() {
    document.body.classList.remove("sidebar-open");
  }

  function toggleSidebar() {
    if (window.innerWidth >= 861) {
      var collapsed = document.body.classList.toggle("sidebar-collapsed");
      localStorage.setItem("notes.sidebar", collapsed ? "0" : "1");
      $("btn-menu").title = collapsed ? "Показать список заметок" : "Скрыть список заметок";
      return;
    }
    if (document.body.classList.contains("sidebar-open")) closeSidebar();
    else openSidebar();
  }

  /* ---------------- модальные окна ---------------- */

  function closeModal() {
    $("modal").classList.add("hidden");
    $("modal").innerHTML = "";
  }

  function openModal(opts) {
    var overlay = $("modal");
    var wrap = document.createElement("div");
    wrap.className = "modal-card";

    var h = document.createElement("h2");
    h.textContent = opts.title;
    wrap.appendChild(h);

    if (opts.text) {
      var p = document.createElement("p");
      p.className = "modal-text";
      p.textContent = opts.text;
      wrap.appendChild(p);
    }

    var inputs = {};
    (opts.fields || []).forEach(function (f) {
      var label = document.createElement("label");
      label.className = "field";
      label.textContent = f.label;
      var input;
      if (f.type === "select") {
        input = document.createElement("select");
        (f.options || []).forEach(function (o) {
          var opt = document.createElement("option");
          opt.value = o.value;
          opt.textContent = o.label;
          if (o.value === f.value) opt.selected = true;
          input.appendChild(opt);
        });
      } else {
        input = document.createElement("input");
        input.type = "text";
        input.value = f.value || "";
        input.placeholder = f.placeholder || "";
      }
      label.appendChild(input);
      wrap.appendChild(label);
      inputs[f.name] = input;
    });

    var actions = document.createElement("div");
    actions.className = "modal-actions";

    var cancel = document.createElement("button");
    cancel.className = "btn ghost";
    cancel.textContent = opts.cancelLabel || "Отмена";
    cancel.addEventListener("click", closeModal);
    actions.appendChild(cancel);

    var ok = document.createElement("button");
    ok.className = "btn primary" + (opts.danger ? " danger" : "");
    ok.textContent = opts.submitLabel || "Сохранить";
    actions.appendChild(ok);
    wrap.appendChild(actions);

    function submit() {
      var values = {};
      Object.keys(inputs).forEach(function (k) {
        values[k] = inputs[k].value;
      });
      ok.disabled = true;
      Promise.resolve(opts.onSubmit(values))
        .then(function () {
          closeModal();
        })
        .catch(function (e) {
          setStatus(e.message, "warn");
          ok.disabled = false;
        });
    }

    ok.addEventListener("click", submit);
    wrap.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && ev.target.tagName === "INPUT") {
        ev.preventDefault();
        submit();
      }
    });

    overlay.innerHTML = "";
    overlay.appendChild(wrap);
    overlay.classList.remove("hidden");
    var first = wrap.querySelector("input");
    if (first) {
      first.focus();
      first.select();
    }
    return wrap;
  }

  function folderOptions(includeRoot) {
    var opts = [];
    if (includeRoot) opts.push({ value: "", label: "(корень хранилища)" });
    state.folders.forEach(function (f) {
      opts.push({ value: f, label: f.split("/").join(" / ") });
    });
    return opts;
  }

  function currentDir() {
    if (!state.current) return "";
    var parts = state.current.split("/");
    parts.pop();
    return parts.join("/");
  }

  /* ---------------- действия ---------------- */

  function askNewNote(dir) {
    openModal({
      title: "Новая заметка",
      fields: [
        { name: "title", label: "Название", type: "text", placeholder: "Например: Идеи на неделю" },
        { name: "dir", label: "Папка", type: "select", options: folderOptions(true), value: dir != null ? dir : currentDir() }
      ],
      submitLabel: "Создать",
      onSubmit: async function (v) {
        if (!v.title.trim()) throw new Error("Введите название");
        var res = await apiPost("/api/create", { title: v.title.trim(), dir: v.dir });
        await refresh();
        await openNote(res.path);
      }
    });
  }

  function askNewFolder(parent) {
    openModal({
      title: "Новая папка",
      fields: [
        { name: "name", label: "Название папки", type: "text", placeholder: "Например: Проекты" },
        { name: "parent", label: "Внутри папки", type: "select", options: folderOptions(true), value: parent || "" }
      ],
      submitLabel: "Создать",
      onSubmit: async function (v) {
        if (!v.name.trim()) throw new Error("Введите название");
        await apiPost("/api/folder/create", { name: v.name.trim(), parent: v.parent });
        await refresh();
      }
    });
  }

  async function askProps(path) {
    var data;
    try {
      data = await apiGet("/api/note?path=" + encodeURIComponent(path));
    } catch (e) {
      setStatus(e.message, "warn");
      return;
    }
    var p = data.props || {};
    openModal({
      title: "Свойства заметки",
      text: "Пустые поля удаляются из шапки. Теги — через запятую.",
      fields: [
        { name: "number", label: "Номер", type: "text", value: p.number || "" },
        { name: "topic", label: "Тема", type: "text", value: p.topic || "" },
        { name: "date", label: "Дата (ГГГГ-ММ-ДД)", type: "text", value: p.date || "" },
        { name: "status", label: "Статус", type: "text", value: p.status || "" },
        {
          name: "tags",
          label: "Теги через запятую",
          type: "text",
          value: (p.tags || []).join(", ")
        }
      ],
      submitLabel: "Сохранить",
      onSubmit: async function (v) {
        var props = {};
        if (v.number.trim()) props.number = v.number.trim();
        if (v.topic.trim()) props.topic = v.topic.trim();
        if (v.date.trim()) props.date = v.date.trim();
        if (v.status.trim()) props.status = v.status.trim();
        props.tags = String(v.tags || "")
          .split(",")
          .map(function (t) {
            return t.trim();
          })
          .filter(Boolean);
        await apiPost("/api/props", { path: path, props: props });
        await refresh();
        if (state.current === path) await openNote(path);
        setStatus("свойства сохранены");
      }
    });
  }

  function askRenameNote(path) {
    var title = path.split("/").pop().replace(/\.md$/, "");
    openModal({
      title: "Переименовать заметку",
      fields: [{ name: "title", label: "Новое имя", type: "text", value: title }],
      submitLabel: "Переименовать",
      onSubmit: async function (v) {
        var res = await apiPost("/api/rename", { path: path, title: v.title });
        await refresh();
        if (state.current === path) await openNote(res.path);
      }
    });
  }

  function askRenameFolder(dir) {
    openModal({
      title: "Переименовать папку",
      fields: [{ name: "name", label: "Новое имя", type: "text", value: dir.split("/").pop() }],
      submitLabel: "Переименовать",
      onSubmit: async function (v) {
        await apiPost("/api/folder/rename", { dir: dir, name: v.name });
        await refresh();
      }
    });
  }

  function askMoveNote(path) {
    openModal({
      title: "Переместить заметку",
      fields: [{ name: "dir", label: "Куда", type: "select", options: folderOptions(true), value: currentDir() }],
      submitLabel: "Переместить",
      onSubmit: async function (v) {
        var res = await apiPost("/api/note/move", { path: path, dir: v.dir });
        await refresh();
        if (state.current === path) await openNote(res.path);
      }
    });
  }

  function askDeleteNote(path) {
    openModal({
      title: "Удалить заметку?",
      text: "Файл переедет в папку .trash внутри хранилища — вернуть можно оттуда.",
      submitLabel: "Удалить",
      danger: true,
      onSubmit: async function () {
        await apiPost("/api/trash", { path: path });
        await refresh();
        if (state.current === path) showEmpty();
      }
    });
  }

  function askDeleteFolder(dir) {
    openModal({
      title: "Удалить папку?",
      text: 'Папка «' + dir + '» вместе со всем содержимым переедет в .trash внутри хранилища.',
      submitLabel: "Удалить",
      danger: true,
      onSubmit: async function () {
        await apiPost("/api/folder/trash", { dir: dir });
        await refresh();
        if (state.current && state.current.indexOf(dir + "/") === 0) showEmpty();
      }
    });
  }

  function openCloudSetup() {
    var cur = (window.Store && window.Store.config && window.Store.config()) || {};
    openModal({
      title: "Облачный режим (GitHub)",
      text:
        "Заметки будут храниться в приватном репозитории GitHub и открываться на телефоне без вашего компьютера.\n\n" +
        "Нужен fine-grained token с правом Contents: Read and write только на этот репозиторий. " +
        "Токен хранится в этом браузере.",
      fields: [
        {
          name: "repo",
          label: "Репозиторий (владелец/имя)",
          type: "text",
          value: cur.owner ? cur.owner + "/" + cur.repo : "",
          placeholder: "gor802018-code/vault-notes"
        },
        { name: "branch", label: "Ветка", type: "text", value: cur.branch || "main" },
        { name: "token", label: "Токен GitHub", type: "text", value: cur.token || "" }
      ],
      submitLabel: "Включить",
      onSubmit: async function (v) {
        var parts = String(v.repo || "").split("/");
        if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
          throw new Error("Укажите репозиторий как владелец/имя");
        }
        if (!v.token.trim()) throw new Error("Нужен токен");
        window.Store.configure(parts[0], parts[1], v.branch, v.token);
        setStatus("облачный режим включён, перезагрузка…");
        setTimeout(function () {
          location.reload();
        }, 600);
      }
    });
  }

  function askSettings() {
    var cloud = window.Store && window.Store.isCloud();
    if (cloud) {
      var c = window.Store.config();
      var wrap = openModal({
        title: "Настройки",
        text: "Облачный режим: " + c.owner + "/" + c.repo + " (ветка " + (c.branch || "main") + ").\n" + window.location.origin,
        fields: [],
        cancelLabel: "Закрыть",
        submitLabel: "Сменить доступ",
        onSubmit: async function () {
          setTimeout(openCloudSetup, 0);
        }
      });
      var extra = document.createElement("div");
      extra.className = "modal-extra";
      extra.innerHTML =
        '<button class="btn" data-act="sync">Синхронизировать</button>' +
        '<button class="btn" data-act="local">Вернуться к локальному режиму</button>';
      wrap.insertBefore(extra, wrap.querySelector(".modal-actions"));
      extra.addEventListener("click", async function (ev) {
        var btn = ev.target.closest("button");
        if (!btn) return;
        if (btn.getAttribute("data-act") === "local") {
          window.Store.disable();
          closeModal();
          location.reload();
          return;
        }
        setStatus("синхронизация…");
        try {
          await window.Store.sync();
          await refresh();
          var s = window.Store.state();
          setStatus(s.error ? s.error : "синхронизировано", s.error ? "warn" : "");
        } catch (e) {
          setStatus(e.message, "warn");
        }
      });
      return;
    }
    var localWrap = openModal({
      title: "Настройки",
      text:
        "Локальный режим. Хранилище: " + state.vault + "\nАдрес для телефона: " + window.location.origin +
        "\nЗаметки — обычные .md файлы.",
      fields: [{ name: "vault", label: "Папка хранилища (после перезапуска)", type: "text", value: state.vault }],
      submitLabel: "Сохранить путь",
      onSubmit: async function (v) {
        await apiPost("/api/config", { vault: v.vault });
        setStatus("путь сохранён, перезапустите приложение", "warn");
      }
    });
    var localExtra = document.createElement("div");
    localExtra.className = "modal-extra";
    localExtra.innerHTML = '<button class="btn" data-act="cloud">Облачный режим (GitHub)</button>';
    localWrap.insertBefore(localExtra, localWrap.querySelector(".modal-actions"));
    localExtra.addEventListener("click", function (ev) {
      if (!ev.target.closest("button")) return;
      closeModal();
      openCloudSetup();
    });
  }

  function reveal(path) {
    apiPost("/api/reveal", { path: path })
      .then(function () {
        setStatus("открыто в проводнике");
      })
      .catch(function (e) {
        setStatus(e.message, "warn");
      });
  }

  function noteMenu(path, x, y) {
    openMenu(
      [
        {
          label: "Открыть",
          run: function () {
            openNote(path);
          }
        },
        {
          label: "Свойства…",
          run: function () {
            askProps(path);
          }
        },
        {
          label: "Переименовать",
          run: function () {
            askRenameNote(path);
          }
        },
        {
          label: "Переместить…",
          run: function () {
            askMoveNote(path);
          }
        },
        {
          label: "Показать в проводнике",
          run: function () {
            reveal(path);
          }
        },
        { sep: true },
        {
          label: "Удалить",
          danger: true,
          run: function () {
            askDeleteNote(path);
          }
        }
      ],
      x,
      y
    );
  }

  function folderMenu(dir, x, y) {
    openMenu(
      [
        {
          label: "Новая заметка здесь",
          run: function () {
            askNewNote(dir);
          }
        },
        {
          label: "Новая папка внутри",
          run: function () {
            askNewFolder(dir);
          }
        },
        { sep: true },
        {
          label: "Переименовать",
          run: function () {
            askRenameFolder(dir);
          }
        },
        {
          label: "Показать в проводнике",
          run: function () {
            reveal(dir);
          }
        },
        { sep: true },
        {
          label: "Удалить папку",
          danger: true,
          run: function () {
            askDeleteFolder(dir);
          }
        }
      ],
      x,
      y
    );
  }

  /* ---------------- дерево: события ---------------- */

  function bindTree() {
    var tree = $("tree");

    tree.addEventListener("click", function (ev) {
      var dots = ev.target.closest(".dots");
      if (dots) {
        ev.stopPropagation();
        var row = dots.closest(".row");
        var rect = dots.getBoundingClientRect();
        if (row.classList.contains("folder-row")) folderMenu(row.getAttribute("data-dir"), rect.left, rect.bottom + 4);
        else noteMenu(row.getAttribute("data-path"), rect.left, rect.bottom + 4);
        return;
      }
      var twisty = ev.target.closest(".twisty");
      var folderRow = ev.target.closest(".folder-row");
      if (twisty || folderRow) {
        toggleFolder((folderRow || ev.target.closest(".node")).getAttribute("data-dir"));
        return;
      }
      var noteRow = ev.target.closest(".note-row");
      if (noteRow) openNote(noteRow.getAttribute("data-path"));
    });

    tree.addEventListener("contextmenu", function (ev) {
      var row = ev.target.closest(".row");
      if (!row) return;
      ev.preventDefault();
      if (row.classList.contains("folder-row")) folderMenu(row.getAttribute("data-dir"), ev.clientX, ev.clientY);
      else noteMenu(row.getAttribute("data-path"), ev.clientX, ev.clientY);
    });

    tree.addEventListener("dragstart", function (ev) {
      if (ev.target.closest(".dots")) {
        ev.preventDefault();
        return;
      }
      var row = ev.target.closest(".note-row");
      if (!row) return;
      state.dragPath = row.getAttribute("data-path");
      row.classList.add("dragging");
      ev.dataTransfer.setData("text/plain", state.dragPath);
      ev.dataTransfer.effectAllowed = "move";
    });

    tree.addEventListener("dragend", function () {
      state.dragPath = null;
      Array.prototype.forEach.call(tree.querySelectorAll(".dragging, .drop-target"), function (n) {
        n.classList.remove("dragging", "drop-target");
      });
    });

    tree.addEventListener("dragover", function (ev) {
      if (!state.dragPath) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      var folderRow = ev.target.closest(".folder-row");
      Array.prototype.forEach.call(tree.querySelectorAll(".drop-target"), function (n) {
        n.classList.remove("drop-target");
      });
      if (folderRow) folderRow.classList.add("drop-target");
    });

    tree.addEventListener("drop", async function (ev) {
      if (!state.dragPath) return;
      ev.preventDefault();
      var folderRow = ev.target.closest(".folder-row");
      var target = folderRow ? folderRow.getAttribute("data-dir") : "";
      var moving = state.dragPath;
      state.dragPath = null;
      try {
        var res = await apiPost("/api/note/move", { path: moving, dir: target });
        await refresh();
        if (state.current === moving) await openNote(res.path);
        setStatus("перемещено");
      } catch (e) {
        setStatus(e.message, "warn");
      }
    });
  }

  /* ---------------- форматирование ---------------- */

  function surround(before, after) {
    var ta = $("editor");
    var start = ta.selectionStart;
    var end = ta.selectionEnd;
    var text = ta.value;
    var selected = text.slice(start, end);
    ta.value = text.slice(0, start) + before + selected + after + text.slice(end);
    var pos = start + before.length + selected.length;
    ta.focus();
    ta.setSelectionRange(pos, pos);
    onEdit();
  }

  function prefixLine(prefix) {
    var ta = $("editor");
    var start = ta.selectionStart;
    var text = ta.value;
    var lineStart = text.lastIndexOf("\n", start - 1) + 1;
    ta.value = text.slice(0, lineStart) + prefix + text.slice(lineStart);
    var pos = start + prefix.length;
    ta.focus();
    ta.setSelectionRange(pos, pos);
    onEdit();
  }

  function handleToolbar(ev) {
    var btn = ev.target.closest("button[data-act]");
    if (!btn) return;
    ev.preventDefault();
    var act = btn.getAttribute("data-act");
    if (act === "bold") surround("**", "**");
    else if (act === "mark") surround("==", "==");
    else if (act === "callout") prefixLine("> [!note] ");
    else if (act === "italic") surround("_", "_");
    else if (act === "code") surround("`", "`");
    else if (act === "h2") prefixLine("## ");
    else if (act === "list") prefixLine("- ");
    else if (act === "task") prefixLine("- [ ] ");
    else if (act === "quote") prefixLine("> ");
    else if (act === "link") surround("[", "](https://)");
    else if (act === "number") prefixLine("1. ");
  }

  /* ---------------- события ---------------- */

  function bind() {
    $("btn-new").addEventListener("click", function () {
      askNewNote(currentDir());
    });
    $("btn-new-folder").addEventListener("click", function () {
      askNewFolder(currentDir());
    });
    $("btn-save").addEventListener("click", saveNow);
    $("btn-more").addEventListener("click", function (ev) {
      ev.stopPropagation();
      if (!state.current) return;
      var rect = $("btn-more").getBoundingClientRect();
      noteMenu(state.current, rect.right - 220, rect.bottom + 4);
    });
    $("btn-menu").addEventListener("click", toggleSidebar);
    $("side-resizer").addEventListener("mousedown", function (ev) {
      ev.preventDefault();
      document.body.classList.add("resizing");
      var startX = ev.clientX;
      var startW = $("sidebar").getBoundingClientRect().width;
      function move(e) {
        var w = Math.max(180, Math.min(560, startW + e.clientX - startX));
        document.documentElement.style.setProperty("--side-w", w + "px");
      }
      function up() {
        document.body.classList.remove("resizing");
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        var w = Math.round($("sidebar").getBoundingClientRect().width);
        localStorage.setItem("notes.side-w", String(w));
      }
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
    $("side-resizer").addEventListener("dblclick", function () {
      var collapsed = document.body.classList.toggle("sidebar-collapsed");
      localStorage.setItem("notes.sidebar", collapsed ? "0" : "1");
      $("btn-menu").title = collapsed ? "Показать список заметок" : "Скрыть список заметок";
    });
    $("btn-tags").addEventListener("click", function () {
      setTagsPanel(!tagsPanelOpen());
    });
    $("tag-filter").addEventListener("click", function () {
      state.filterTag = null;
      renderTags();
      renderTree();
    });
    $("btn-view").addEventListener("click", toggleView);
    $("btn-graph").addEventListener("click", openGraph);
    $("graph-close").addEventListener("click", closeGraph);
    $("graph-canvas").addEventListener("click", function (ev) {
      var rect = this.getBoundingClientRect();
      var mx = ev.clientX - rect.left;
      var my = ev.clientY - rect.top;
      var best = null;
      var bestD = 20 * 20;
      graphNodes.forEach(function (n) {
        var dx = n.x - mx;
        var dy = n.y - my;
        var d = dx * dx + dy * dy;
        if (d < bestD) {
          bestD = d;
          best = n;
        }
      });
      if (best) {
        closeGraph();
        openNote(best.path);
      }
    });
    window.addEventListener("resize", function () {
      if ($("graph-modal").classList.contains("hidden")) return;
      var canvas = $("graph-canvas");
      layoutForce(graphNodes, graphLinks, canvas.clientWidth || window.innerWidth, canvas.clientHeight || 500);
      drawGraph();
    });
    $("search").addEventListener("input", onSearch);
    $("editor").addEventListener("input", onEdit);
    $("editor").addEventListener("scroll", function () {
      var hl = $("hl");
      if (!hl) return;
      hl.scrollTop = $("editor").scrollTop;
      hl.scrollLeft = $("editor").scrollLeft;
    });
    $("editor").addEventListener("keydown", function (ev) {
      if (ev.key === "Tab") {
        ev.preventDefault();
        var ta = ev.target;
        var start = ta.selectionStart;
        ta.value = ta.value.slice(0, start) + "  " + ta.value.slice(ta.selectionEnd);
        ta.setSelectionRange(start + 2, start + 2);
        onEdit();
      }
    });
    $("toolbar").addEventListener("mousedown", handleToolbar);
    $("toolbar").addEventListener("click", function (ev) {
      ev.preventDefault();
    });
    $("color-pick").addEventListener("change", function () {
      var color = this.value;
      this.value = "";
      if (color) surround("{" + color + ":", "}");
    });
    $("modal").addEventListener("click", function (ev) {
      if (ev.target === $("modal")) closeModal();
    });
    $("veil").addEventListener("click", closeSidebar);
    $("btn-sidebar-settings").addEventListener("click", function () {
      closeSidebar();
      askSettings();
    });
    document.addEventListener("click", function (ev) {
      if (!ev.target.closest("#ctxmenu")) closeMenu();
    });
    document.addEventListener("scroll", closeMenu, true);

    document.addEventListener("keydown", function (ev) {
      var mod = ev.ctrlKey || ev.metaKey;
      var key = (ev.key || "").toLowerCase();
      if (mod && key === "s") {
        ev.preventDefault();
        saveNow();
      } else if (mod && key === "e") {
        ev.preventDefault();
        toggleView();
      } else if (mod && key === "n") {
        ev.preventDefault();
        askNewNote(currentDir());
      } else if (ev.key === "Escape") {
        closeModal();
        closeMenu();
        closeSidebar();
        closeGraph();
      }
    });

    window.addEventListener("beforeunload", function (ev) {
      if (state.dirty) {
        ev.preventDefault();
        ev.returnValue = "";
      }
    });
  }

  async function refresh() {
    var data = await apiGet("/api/bootstrap");
    state.notes = data.notes || [];
    state.folders = data.folders || [];
    state.tags = data.tags || [];
    state.vault = data.vault || "";
    graphCache = null;
    renderTags();
    renderTree();
  }

  async function boot() {
    bind();
    applyTagsPanel();
    localStorage.removeItem("notes.tree");
    var sideW = localStorage.getItem("notes.side-w");
    if (sideW) {
      document.documentElement.style.setProperty("--side-w", sideW + "px");
    }
    if (localStorage.getItem("notes.sidebar") === "0" && window.innerWidth >= 861) {
      document.body.classList.add("sidebar-collapsed");
      $("btn-menu").title = "Показать список заметок";
    }
    bindTree();
    applyLayout();
    setInterval(updateSyncState, 3000);
    window.addEventListener("online", updateSyncState);
    window.addEventListener("offline", updateSyncState);
    if (window.Store && window.Store.onChange) {
      window.Store.onChange(async function () {
        await refresh();
        if (state.current && !state.dirty) {
          try {
            var data = await apiGet("/api/note?path=" + encodeURIComponent(state.current));
            state.props = data.props || {};
            $("editor").value = data.body;
            renderPreview();
            updateCounts();
            setStatus("обновлено с сервера");
          } catch (e) {
            /* заметку могли удалить — оставляем как есть */
          }
        }
      });
    }
    try {
      await refresh();
    } catch (e) {
      setStatus("Сервер недоступен: " + e.message, "warn");
      return;
    }
    var last = localStorage.getItem("notes.last");
    if (last) openNote(last);
    else if (state.notes.length) openNote(state.notes[0].path);
    else showEmpty();
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
