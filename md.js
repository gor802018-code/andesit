/* Минимальный рендер Markdown → HTML. Без зависимостей. */
(function () {
  var COLORS = {
    red: 1,
    orange: 1,
    yellow: 1,
    green: 1,
    blue: 1,
    purple: 1,
    gray: 1
  };

  var CALLOUTS = {
    note: "Заметка",
    tip: "Идея",
    info: "Инфо",
    warning: "Внимание",
    danger: "Опасно",
    quote: "Цитата"
  };

  function esc(s) {
    return s.replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function inline(raw) {
    var s = esc(raw);
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/__([^_]+)__/g, "<strong>$1</strong>");
    s = s.replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>");
    s = s.replace(/(^|[\s(])_([^_\n]+)_/g, "$1<em>$2</em>");
    s = s.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    s = s.replace(/==([^=\n]+)==/g, "<mark>$1</mark>");
    s = s.replace(/\{(\w+):([^}\n]*)\}/g, function (m, name, body) {
      return COLORS[name] ? '<span class="c-' + name + '">' + body + "</span>" : m;
    });
    s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, function (_m, target, alias) {
      var label = alias || target;
      return '<a href="#" class="wikilink" data-target="' + target + '">' + label + "</a>";
    });
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img src="$2" alt="$1">');
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    s = s.replace(/(^|\s)(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
    return s;
  }

  function isTableSep(line) {
    return /^\s*\|?[\s:-]*-[\s|:-]*\|?\s*$/.test(line) && line.indexOf("-") >= 0 && line.indexOf("|") >= 0;
  }

  function render(src) {
    var lines = String(src || "").replace(/\r\n/g, "\n").split("\n");
    var out = [];
    var i = 0;
    var listStack = [];

    function closeList() {
      while (listStack.length) out.push("</" + listStack.pop() + ">");
    }

    while (i < lines.length) {
      var line = lines[i];

      var fence = line.match(/^\s*```(\w*)/);
      if (fence) {
        var lang = fence[1];
        var buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) {
          buf.push(lines[i]);
          i++;
        }
        i++;
        out.push('<pre><code' + (lang ? ' class="lang-' + lang + '"' : "") + ">" + esc(buf.join("\n")) + "</code></pre>");
        continue;
      }

      if (!line.trim()) {
        closeList();
        i++;
        continue;
      }

      if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
        closeList();
        out.push("<hr>");
        i++;
        continue;
      }

      var h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        closeList();
        var level = h[1].length;
        out.push("<h" + level + ">" + inline(h[2].trim()) + "</h" + level + ">");
        i++;
        continue;
      }

      if (/^\s*>/.test(line)) {
        closeList();
        var quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        var head = (quote[0] || "").match(/^\[!(\w+)\]\s*(.*)$/);
        if (head) {
          var kind = head[1].toLowerCase();
          var title = head[2].trim() || CALLOUTS[kind] || head[1];
          var body = quote.slice(1).join("\n");
          out.push(
            '<div class="callout callout-' +
              (CALLOUTS[kind] ? kind : "note") +
              '"><div class="callout-title">' +
              inline(title) +
              "</div>" +
              (body.trim() ? '<div class="callout-body">' + render(body) + "</div>" : "") +
              "</div>"
          );
        } else {
          out.push("<blockquote>" + render(quote.join("\n")) + "</blockquote>");
        }
        continue;
      }

      if (line.indexOf("|") >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        closeList();
        var head = line.split("|").map(function (c) { return c.trim(); });
        if (head[0] === "") head.shift();
        if (head[head.length - 1] === "") head.pop();
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].indexOf("|") >= 0 && lines[i].trim()) {
          var cells = lines[i].split("|").map(function (c) { return c.trim(); });
          if (cells[0] === "") cells.shift();
          if (cells[cells.length - 1] === "") cells.pop();
          rows.push(cells);
          i++;
        }
        var html = "<table><thead><tr>";
        head.forEach(function (c) { html += "<th>" + inline(c) + "</th>"; });
        html += "</tr></thead><tbody>";
        rows.forEach(function (r) {
          html += "<tr>";
          r.forEach(function (c) { html += "<td>" + inline(c) + "</td>"; });
          html += "</tr>";
        });
        html += "</tbody></table>";
        out.push(html);
        continue;
      }

      var li = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
      if (li) {
        var ordered = /\d/.test(li[2]);
        var want = ordered ? "ol" : "ul";
        if (listStack.length && listStack[listStack.length - 1] !== want) closeList();
        if (!listStack.length) {
          out.push("<" + want + ">");
          listStack.push(want);
        }
        var text = li[3];
        var task = text.match(/^\[( |x|X)\]\s+(.*)$/);
        if (task) {
          var checked = task[1].toLowerCase() === "x" ? " checked" : "";
          out.push('<li class="task"><input type="checkbox" disabled' + checked + "> " + inline(task[2]) + "</li>");
        } else {
          out.push("<li>" + inline(text) + "</li>");
        }
        i++;
        continue;
      }

      closeList();
      var para = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^\s*(#{1,6}\s|>|```|[-*+]\s|\d+[.)]\s)/.test(lines[i]) &&
        !(lines[i].indexOf("|") >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1]))
      ) {
        para.push(lines[i]);
        i++;
      }
      out.push("<p>" + para.map(inline).join("<br>") + "</p>");
    }
    closeList();
    return out.join("\n");
  }

  window.renderMarkdown = render;
})();
