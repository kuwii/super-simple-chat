/*
 * markdown.js — lightweight Markdown renderer (zero dependencies, builds plain DOM).
 *
 * Supported (for rendering assistant replies):
 * - Bold: `**x**` / `__x__`
 * - Italic: `*x*` / `_x_`
 * - Strikethrough: `~~x~~`
 * - Headings: `#` to `######` (ATX style; a space is required after the #s; a trailing closing # sequence is stripped)
 * - Horizontal rule: a single line with ≥3 `-` / `*` / `_` (spaces allowed, e.g. `- - -`)
 * - Code blocks: ``` / ~~~ fences (no highlighting; block content is shown verbatim and not parsed as Markdown;
 *   an unclosed fence while streaming is rendered as a code block as well)
 * - Inline code: `x` (content shown verbatim; supports single/double backtick delimiters and may contain a single backtick)
 * - Blockquotes: `>` prefix (the quoted block is itself block-parsed: paragraphs / lists / tables / headings /
 *   horizontal rules / code blocks / nested quotes)
 * - Unordered / ordered lists (including indented nesting and the start number of ordered lists)
 * - GFM pipe tables (with `:---` / `:--:` / `---:` alignment)
 *
 * Explicitly not supported:
 * - Custom HTML is neither parsed nor rendered (everything is built with DOM APIs, which rules out XSS by design)
 * - Links, images, Setext-style headings (underlined with = / -) and the like are not parsed;
 *   such syntax is shown as literal text
 * - Blockquotes only accept lines starting with `>` (lazy continuation is unsupported); blank lines inside a quote
 *   do not end it
 * - Emphasis with `_` / `__` is constrained by word boundaries so that snake_case is not damaged
 * - Block detection is on the lenient side: headings / horizontal rules / code fences / quotes / lists / table rows
 *   start a new block even when they directly follow a paragraph (CommonMark's "must not interrupt a paragraph" rule
 *   is not followed strictly, matching how LLMs tend to emit output)
 *
 * Design constraints:
 * - While streaming, each call receives "the complete text so far"; this module is stateless and can be called
 *   repeatedly (idempotent: clears the container and rebuilds); the caller decides whether to re-render.
 * - Paragraphs / list items preserve line breaks (pre-wrap), so a single newline still renders as a line break,
 *   matching the chat experience.
 */
(function () {
  'use strict';

  window.SSC = window.SSC || {};

  var MD = {};

  /* whitespace (spaces / tabs only; lines are already split, so no newlines) and word character (including CJK / digits / _) predicates */
  var RE_SPACE = /[ \t]/;
  var RE_WORD = /[\p{L}\p{N}_]/u;

  /* Inline emphasis marker definitions: longer marks take priority (at the same position ** beats *).
     boundary=true means both sides of the opening/closing mark must satisfy a word boundary (only _ / __, to avoid
     misreading snake_case). */
  var INLINE_MARKS = [
    { mark: '**', tag: 'strong', boundary: false },
    { mark: '__', tag: 'strong', boundary: true },
    { mark: '~~', tag: 'del', boundary: false },
    { mark: '*', tag: 'em', boundary: false },
    { mark: '_', tag: 'em', boundary: true }
  ];

  /* list item match: (indent)(marker)(content); ordered markers accept both 1. and 1) */
  var RE_LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+([\s\S]*)$/;

  /* separator row cell: optional alignment colon + at least one hyphen */
  var RE_TABLE_CELL_SEP = /^:?-+:?$/;

  /* heading: at most 3 leading spaces + 1~6 # + at least one space/tab + heading content (may be empty) */
  var RE_HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;

  /* horizontal rule: ≥3 of the same - / * / _ (spaces/tabs allowed). This must be checked before lists: `- - -`
     also matches the list item format, and the horizontal rule wins. */
  var RE_HR = /^ {0,3}([-*_])([ \t]*\1){2,}[ \t]*$/;

  /* code fence opening line: ≥3 backticks or tildes (at most 3 leading spaces), followed by an optional info string (language name, unused in v1) */
  var RE_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;

  /* blockquote line: at most 3 leading spaces + `>` (a single space after `>` is stripped by renderBlockquote) */
  var RE_QUOTE = /^ {0,3}>/;

  /* ---------- Public API ---------- */

  /**
   * Render Markdown text into a container element (clears the container first and rebuilds, idempotent).
   * While streaming, passing "the complete text so far" on every call is safe to re-render.
   * @param {Element} container target container (the assistant content, .content)
   * @param {string} text complete Markdown text
   * @param {boolean} streaming true = streaming; appends a blinking cursor ▍ at the end of the content
   * @returns {void}
   */
  MD.renderInto = function (container, text, streaming) {
    if (!container) return;
    container.innerHTML = '';
    if (!text) return;

    var lines = String(text).split(/\r\n|\r|\n/);
    var lastBlock = renderBlocks(container, lines);
    if (streaming && lastBlock) appendCursor(lastBlock);
  };

  /* ---------- Block-level parsing ---------- */

  /**
   * Block-level main loop: skip blank lines, recognize blocks in the priority order code fence / heading /
   * horizontal rule / table / list / blockquote / paragraph, and append them to parent. The check order is the
   * priority: e.g. `- - -` hits the horizontal rule before the list, and code fences are checked first so the fence
   * content is skipped as a whole (lines inside the block no longer take part in block detection).
   * @param {Element} parent block container
   * @param {Array<string>} lines text split into lines
   * @returns {Element|null} the block element rendered last (for positioning the streaming cursor); null when no
   *   block was rendered
   */
  function renderBlocks(parent, lines) {
    var lastBlock = null;
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (isBlank(line)) { i++; continue; }
      if (isFenceOpen(line)) {
        var cb = renderCodeBlock(parent, lines, i);
        lastBlock = cb.el;
        i = cb.end;
      } else if (isHeading(line)) {
        lastBlock = renderHeading(parent, line);
        i++;
      } else if (isHr(line)) {
        lastBlock = renderHr(parent);
        i++;
      } else if (isTableStart(lines, i)) {
        lastBlock = renderTable(parent, lines, i);
        i = tableEndIndex(lines, i);
      } else if (isListLine(line)) {
        var r = renderList(parent, lines, i);
        lastBlock = r.root;
        i = r.end;
      } else if (isQuoteLine(line)) {
        var qEnd = quoteEndIndex(lines, i);
        lastBlock = renderBlockquote(parent, lines, i, qEnd);
        i = qEnd;
      } else {
        lastBlock = renderParagraph(parent, lines, i);
        i = paragraphEndIndex(lines, i);
      }
    }
    return lastBlock;
  }

  /**
   * Render one paragraph: consecutive lines that are "non-blank, not a list item, not a table start", separated by
   * \n text nodes (together with pre-wrap this makes a single newline a line break).
   * @param {Element} parent block container
   * @param {Array<string>} lines all lines
   * @param {number} start index of the paragraph's first line
   * @returns {HTMLParagraphElement} paragraph element
   */
  function renderParagraph(parent, lines, start) {
    var p = document.createElement('p');
    p.className = 'md-p';
    var end = paragraphEndIndex(lines, start);
    /* inline-render line by line; insert a line-break text node between lines */
    for (var i = start; i < end; i++) {
      if (i > start) p.appendChild(document.createTextNode('\n'));
      renderInline(p, lines[i]);
    }
    parent.appendChild(p);
    return p;
  }

  /**
   * Compute the paragraph end line index (exclusive): consecutive lines that are "non-blank and do not start another
   * block" all belong to the paragraph.
   * @param {Array<string>} lines all lines
   * @param {number} start index of the paragraph's first line
   * @returns {number} index of the first line after the paragraph
   */
  function paragraphEndIndex(lines, start) {
    var i = start;
    while (i < lines.length) {
      var line = lines[i];
      if (isBlank(line) || isFenceOpen(line) || isHeading(line) || isHr(line) ||
          isQuoteLine(line) || isListLine(line) || isTableStart(lines, i)) break;
      i++;
    }
    return i;
  }

  /* ---------- Heading / horizontal rule / code block / blockquote ---------- */

  /**
   * Whether a line is an ATX heading (1~6 # followed by at least one space/tab).
   * @param {string} line line text
   * @returns {boolean}
   */
  function isHeading(line) {
    return RE_HEADING.test(line);
  }

  /**
   * Render a heading (h1~h6) and append it to parent. Heading text is inline-rendered (emphasis / inline code are
   * supported); a trailing closing # sequence (e.g. `# Title #`, with a space before the #) is stripped first so that
   * things like `C#` are not damaged.
   * @param {Element} parent block container
   * @param {string} line heading line text
   * @returns {HTMLElement} heading element (h1~h6)
   */
  function renderHeading(parent, line) {
    var m = line.match(RE_HEADING);
    var el = document.createElement('h' + m[1].length);
    el.className = 'md-h md-h' + m[1].length;
    renderInline(el, m[2].replace(/[ \t]+#+[ \t]*$/, '').trim());
    parent.appendChild(el);
    return el;
  }

  /**
   * Whether a line is a horizontal rule (≥3 of the same - / * / _, spaces allowed).
   * @param {string} line line text
   * @returns {boolean}
   */
  function isHr(line) {
    return RE_HR.test(line);
  }

  /**
   * Render a horizontal rule and append it to parent.
   * @param {Element} parent block container
   * @returns {HTMLHRElement} hr element
   */
  function renderHr(parent) {
    var hr = document.createElement('hr');
    hr.className = 'md-hr';
    parent.appendChild(hr);
    return hr;
  }

  /**
   * Whether a line opens a code fence (≥3 backticks or tildes, followed by an optional language name).
   * @param {string} line line text
   * @returns {boolean}
   */
  function isFenceOpen(line) {
    return RE_FENCE_OPEN.test(line);
  }

  /**
   * Render a fenced code block and append it to parent: content lines are joined with \n and written as a single
   * text node of <code>, with no Markdown parsing at all (bold / line breaks etc. inside the block are shown
   * verbatim).
   * Scanning starts on the next line for the closing fence (same character, length ≥ opening fence, rest of the line
   * whitespace only); if none is found (e.g. the fence is still open while streaming), the end of the text closes it.
   * @param {Element} parent block container
   * @param {Array<string>} lines all lines
   * @param {number} start index of the opening fence line
   * @returns {{el: HTMLPreElement, end: number}} the pre element and the index of the first line after the block
   *   (closing fence already skipped; lines.length when unclosed)
   */
  function renderCodeBlock(parent, lines, start) {
    var fence = lines[start].match(RE_FENCE_OPEN)[1];
    var ch = fence.charAt(0);
    var closeRe = new RegExp('^ {0,3}' + ch + '{' + fence.length + ',}[ \\t]*$');
    var end = lines.length;
    for (var j = start + 1; j < lines.length; j++) {
      if (closeRe.test(lines[j])) { end = j; break; }
    }
    var pre = document.createElement('pre');
    pre.className = 'md-code';
    var code = document.createElement('code');
    code.textContent = lines.slice(start + 1, end).join('\n');
    pre.appendChild(code);
    parent.appendChild(pre);
    return { el: pre, end: end + 1 };
  }

  /**
   * Whether a line belongs to a blockquote (at most 3 leading spaces + `>`).
   * @param {string} line line text
   * @returns {boolean}
   */
  function isQuoteLine(line) {
    return RE_QUOTE.test(line);
  }

  /**
   * Compute the blockquote end line index (exclusive): consecutive quote lines and blank lines all belong to the
   * blockquote (a blank line does not end the quote; the first non-blank line without `>` ends it; lazy continuation
   * is unsupported).
   * @param {Array<string>} lines all lines
   * @param {number} start index of the first quote line
   * @returns {number} index of the first line after the blockquote
   */
  function quoteEndIndex(lines, start) {
    var i = start;
    while (i < lines.length && (isQuoteLine(lines[i]) || isBlank(lines[i]))) i++;
    return i;
  }

  /**
   * Render a blockquote and append it to parent: strip one level of `>` prefix from every line (including the single
   * space after it), then recursively block-parse the stripped inner lines (paragraphs / lists / tables / headings /
   * horizontal rules / code blocks / nested quotes are all fine).
   * @param {Element} parent block container
   * @param {Array<string>} lines all lines
   * @param {number} start index of the first quote line
   * @param {number} end blockquote end line index (exclusive; precomputed by quoteEndIndex)
   * @returns {HTMLBlockquoteElement} blockquote element
   */
  function renderBlockquote(parent, lines, start, end) {
    var inner = [];
    for (var i = start; i < end; i++) {
      inner.push(lines[i].replace(/^ {0,3}>[ \t]?/, ''));
    }
    var q = document.createElement('blockquote');
    q.className = 'md-quote';
    parent.appendChild(q);
    renderBlocks(q, inner);
    return q;
  }

  /* ---------- Tables (GFM pipe tables) ---------- */

  /**
   * Whether line i starts a table: line i contains `|` and line i+1 is a valid separator row.
   * The separator row must contain at least one `|`, so that an ordinary "---" horizontal rule is not mistaken for a
   * single-column table.
   * @param {Array<string>} lines all lines
   * @param {number} i index of the line to check
   * @returns {boolean}
   */
  function isTableStart(lines, i) {
    var header = lines[i];
    if (header.indexOf('|') === -1) return false;
    var next = lines[i + 1];
    return !!next && isTableSeparator(next);
  }

  /**
   * Whether a line is a GFM table separator row: at least one `|`, and every non-empty cell produced by splitting
   * matches `:?-+:?`.
   * @param {string} line line to check
   * @returns {boolean}
   */
  function isTableSeparator(line) {
    if (line.indexOf('|') === -1) return false;
    var cells = splitTableRow(line);
    if (!cells.length) return false;
    for (var i = 0; i < cells.length; i++) {
      if (!RE_TABLE_CELL_SEP.test(cells[i])) return false;
    }
    return true;
  }

  /**
   * Split a table row into an array of cells: drop a paired leading/trailing `|`, split on `|` and trim each cell.
   * Escaped pipes `\|` inside cells are not interpreted (v1 limitation).
   * @param {string} line table row
   * @returns {Array<string>} cell texts (trimmed)
   */
  function splitTableRow(line) {
    var s = line.trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    var last = s.length - 1;
    if (last >= 0 && s.charAt(last) === '|') s = s.slice(0, last);
    var cells = [];
    s.split('|').forEach(function (c) {
      cells.push(c.trim());
    });
    return cells;
  }

  /**
   * Derive the CSS suffix for a column's alignment from the separator cell text.
   * @param {string} sep separator cell text (e.g. `:---` / `:--:` / `---:` / `---`)
   * @returns {string} '' (left-aligned, the default) | 'center' | 'right'
   */
  function alignSuffix(sep) {
    var left = sep.charAt(0) === ':';
    var right = sep.charAt(sep.length - 1) === ':';
    if (left && right) return 'center';
    if (right) return 'right';
    return '';
  }

  /**
   * Render a table and append it to parent. The column count is the maximum cell count across the header and all data
   * rows; short rows are padded with empty cells and long rows truncated, so every row has the same length.
   * @param {Element} parent block container
   * @param {Array<string>} lines all lines
   * @param {number} start index of the header row
   * @returns {HTMLDivElement} table wrapper (.md-table-wrap, horizontally scrollable)
   */
  function renderTable(parent, lines, start) {
    var headerCells = splitTableRow(lines[start]);
    var sepCells = splitTableRow(lines[start + 1]);
    var aligns = [];
    for (var s = 0; s < sepCells.length; s++) aligns.push(alignSuffix(sepCells[s]));

    /* collect data rows and determine the column count (take the maximum, pad the end of shorter rows) */
    var end = tableEndIndex(lines, start);
    var rows = [];
    var cols = headerCells.length;
    for (var r = start + 2; r < end; r++) {
      var cells = splitTableRow(lines[r]);
      rows.push(cells);
      if (cells.length > cols) cols = cells.length;
    }
    for (var pad = aligns.length; pad < cols; pad++) aligns.push('');

    var wrap = document.createElement('div');
    wrap.className = 'md-table-wrap';
    var table = document.createElement('table');
    table.className = 'md-table';

    var thead = document.createElement('thead');
    var htr = document.createElement('tr');
    for (var c = 0; c < cols; c++) {
      var th = document.createElement('th');
      th.className = 'md-cell' + (aligns[c] ? ' md-cell--' + aligns[c] : '');
      renderInline(th, c < headerCells.length ? headerCells[c] : '');
      htr.appendChild(th);
    }
    thead.appendChild(htr);
    table.appendChild(thead);

    var tbody = document.createElement('tbody');
    for (var ri = 0; ri < rows.length; ri++) {
      var tr = document.createElement('tr');
      for (var ci = 0; ci < cols; ci++) {
        var td = document.createElement('td');
        td.className = 'md-cell' + (aligns[ci] ? ' md-cell--' + aligns[ci] : '');
        renderInline(td, rows[ri][ci] != null ? rows[ri][ci] : '');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    parent.appendChild(wrap);
    return wrap;
  }

  /**
   * Compute the table end line index (exclusive): starting from the header, consecutive lines containing `|` belong to
   * the table.
   * @param {Array<string>} lines all lines
   * @param {number} start index of the header row
   * @returns {number} index of the first line after the table
   */
  function tableEndIndex(lines, start) {
    var i = start + 2;
    while (i < lines.length && lines[i].indexOf('|') !== -1) i++;
    return i;
  }

  /* ---------- Lists ---------- */

  /**
   * Whether a line is a list item (unordered - / * / +, or ordered number+dot/paren, followed by at least one
   * whitespace).
   * @param {string} line line to check
   * @returns {boolean}
   */
  function isListLine(line) {
    return RE_LIST_ITEM.test(line);
  }

  /**
   * Measure the leading whitespace width of a line (a tab counts as 2), used for level detection.
   * @param {string} line line text
   * @returns {number} leading whitespace width (in spaces)
   */
  function leadingWidth(line) {
    var w = 0;
    for (var i = 0; i < line.length; i++) {
      var ch = line.charAt(i);
      if (ch === '\t') w += 2;
      else if (ch === ' ') w += 1;
      else break;
    }
    return w;
  }

  /**
   * Compute the list level from the indent width (every 2 spaces are one level).
   * @param {number} width leading whitespace width
   * @returns {number} level (0-based)
   */
  function levelOf(width) {
    return Math.floor(width / 2);
  }

  /**
   * Render a list block (including nesting) and append it to parent.
   * A "stack" keeps the <ul>/<ol> of each level and the most recent <li>: deeper indentation creates a child list
   * inside the parent <li>; shallower indentation returns to an outer level; the same level appends a new <li>.
   * A continuation line that is not a list item and is indented deeper than the last item is merged into that item's
   * content; a blank line or a continuation line with insufficient indent ends the list.
   * @param {Element} parent block container
   * @param {Array<string>} lines all lines
   * @param {number} start index of the first list item line
   * @returns {{root: HTMLUListElement|HTMLOListElement, end: number}} the root list element and the end line index
   *   (exclusive)
   */
  function renderList(parent, lines, start) {
    var first = lines[start].match(RE_LIST_ITEM);
    var firstOrdered = /^\d/.test(first[2]);
    var root = document.createElement(firstOrdered ? 'ol' : 'ul');
    root.className = 'md-list';
    if (firstOrdered) root.start = parseInt(first[2], 10) || 1;
    parent.appendChild(root);

    /* stack entries: { level, listEl, lastLi, indent }, where indent is the leading whitespace width of the latest item */
    var stack = [{
      level: levelOf(leadingWidth(first[1])),
      listEl: root,
      lastLi: null,
      indent: leadingWidth(first[1])
    }];

    var i = start;
    while (i < lines.length) {
      var line = lines[i];
      var m = line.match(RE_LIST_ITEM);
      if (m) {
        var indent = leadingWidth(m[1]);
        var level = levelOf(indent);
        var ordered = /^\d/.test(m[2]);
        var top = stack[stack.length - 1];

        /* shallower indent: go back to an outer level (keep at least the root level) */
        while (stack.length > 1 && level < top.level) {
          stack.pop();
          top = stack[stack.length - 1];
        }
        /* deeper indent: create child lists level by level under the parent item (fill empty intermediate levels on level jumps) */
        while (level > top.level) {
          var sub = document.createElement(ordered ? 'ol' : 'ul');
          sub.className = 'md-list';
          if (ordered) sub.start = parseInt(m[2], 10) || 1;
          if (top.lastLi) top.lastLi.appendChild(sub);
          stack.push({ level: level, listEl: sub, lastLi: null, indent: indent });
          top = stack[stack.length - 1];
        }
        /* same level: append a new <li> and inline-render it */
        var li = document.createElement('li');
        li.className = 'md-li';
        renderInline(li, m[3]);
        top.listEl.appendChild(li);
        top.lastLi = li;
        top.indent = indent;
      } else if (isBlank(line)) {
        break; /* a blank line ends the list (v1: loose lists do not span blank lines) */
      } else {
        /* continuation line: indented deeper than the latest item → merge into it; otherwise the list ends (the line is left to the outer level as a new block) */
        var top2 = stack[stack.length - 1];
        if (top2.lastLi && leadingWidth(line) > top2.indent) {
          top2.lastLi.appendChild(document.createTextNode('\n'));
          renderInline(top2.lastLi, line.trim());
        } else {
          break;
        }
      }
      i++;
    }
    return { root: root, end: i };
  }

  /* ---------- Inline parsing ---------- */

  /**
   * Inline parsing: scan left to right; at each step take the earliest inline code or emphasis marker, render its
   * prefix text, render the marker, then continue with the remaining text; when neither is found, append the whole
   * remainder as plain text.
   * Inline code content is written as plain text (nothing inside is parsed as Markdown);
   * emphasis content is recursively inline-parsed (inline code / other emphasis may appear inside).
   * @param {Element} parent target element
   * @param {string} text inline text
   * @returns {void}
   */
  function renderInline(parent, text) {
    var idx = 0;
    while (idx < text.length) {
      var code = findCodeSpan(text, idx);
      var em = findEmphasis(text, idx);
      /* take whichever comes first; backticks and emphasis delimiters are mutually exclusive characters, so they never share a position */
      var isCode = code && (!em || code.index < em.index);
      if (!code && !em) {
        appendText(parent, text.slice(idx));
        break;
      }
      var markStart = isCode ? code.index : em.index;
      if (markStart > idx) appendText(parent, text.slice(idx, markStart));
      if (isCode) {
        var cEl = document.createElement('code');
        cEl.className = 'md-code-inline';
        cEl.textContent = code.content;
        parent.appendChild(cEl);
        idx = code.end;
      } else {
        var el = document.createElement(em.tag);
        renderInline(el, text.slice(em.index + em.mark.length, em.close));
        parent.appendChild(el);
        idx = em.close + em.mark.length;
      }
    }
  }

  /**
   * Find the earliest inline code starting from `from`: after a run of N backticks (opening delimiter), the first run
   * of exactly N backticks (closing delimiter), with the non-empty text in between as the code content; runs of a
   * different length (shorter or longer) do not close it (so double backticks may contain a single backtick).
   * Returns null when no matching closing delimiter is found (the backticks are then shown literally).
   * @param {string} text full text
   * @param {number} from index to start scanning from
   * @returns {{index:number, end:number, content:string}|null}
   *   index=opening delimiter index, end=first index after the closing delimiter (for advancing the cursor),
   *   content=code content
   */
  function findCodeSpan(text, from) {
    var i = text.indexOf('`', from);
    while (i !== -1) {
      var openLen = 0;
      while (i + openLen < text.length && text.charAt(i + openLen) === '`') openLen++;
      var j = i + openLen;
      while (j < text.length) {
        var k = text.indexOf('`', j);
        if (k === -1) break;
        var closeLen = 0;
        while (k + closeLen < text.length && text.charAt(k + closeLen) === '`') closeLen++;
        if (closeLen === openLen && k > j) {
          return { index: i, end: k + openLen, content: text.slice(i + openLen, k) };
        }
        j = k + closeLen;
      }
      i = text.indexOf('`', i + 1);
    }
    return null;
  }

  /**
   * Find the earliest emphasis marker at or after `from` that also closes successfully: opening positions are
   * compared across all marker types, and at the same position the longer mark wins (e.g. ** before *). For each
   * candidate mark: the opening mark must (when boundary) be preceded by a word boundary and followed by a non-space;
   * the closing mark is the first one after that opening mark that satisfies: non-empty content, content that neither
   * starts nor ends with whitespace, and (when boundary) a following word boundary; a closing `*` may not be followed
   * by another `*` (so the start of ** is not swallowed).
   * @param {string} text full text
   * @param {number} from index to start scanning from
   * @returns {{index:number, close:number, mark:string, tag:string}|null}
   *   index=opening mark index, close=closing mark index; null when not found
   */
  function findEmphasis(text, from) {
    var best = null;
    for (var p = 0; p < INLINE_MARKS.length; p++) {
      var mk = INLINE_MARKS[p];
      var mark = mk.mark;
      var i = text.indexOf(mark, from);
      while (i !== -1) {
        if (best && i >= best.index) break; /* later opening marks cannot be earlier; a longer mark at the same position already won */
        var prevOk = !mk.boundary || i === 0 || !RE_WORD.test(text.charAt(i - 1));
        var afterOpen = text.charAt(i + mark.length);
        var openOk = afterOpen !== '' && !RE_SPACE.test(afterOpen);
        if (prevOk && openOk) {
          var c = text.indexOf(mark, i + mark.length);
          while (c !== -1) {
            var content = text.slice(i + mark.length, c);
            var bodyOk = content.length > 0 &&
              !RE_SPACE.test(content.charAt(0)) &&
              !RE_SPACE.test(content.charAt(content.length - 1));
            if (bodyOk) {
              var afterClose = text.charAt(c + mark.length);
              var closeOk = true;
              if (mk.boundary) closeOk = afterClose === '' || !RE_WORD.test(afterClose);
              else if (mark === '*' && afterClose === '*') closeOk = false; /* avoid swallowing the start of ** */
              if (closeOk) {
                best = { index: i, close: c, mark: mark, tag: mk.tag };
                break; /* the earliest valid closing mark for this opening mark */
              }
            }
            c = text.indexOf(mark, c + 1);
          }
        }
        i = text.indexOf(mark, i + 1);
      }
    }
    return best;
  }

  /* ---------- Utilities ---------- */

  /**
   * Whether a line is blank (whitespace only).
   * @param {string} line line text
   * @returns {boolean}
   */
  function isBlank(line) {
    return line.trim() === '';
  }

  /**
   * Append a non-empty text node (empty strings are skipped so no useless empty nodes are created).
   * @param {Element} parent target element
   * @param {string} text text
   * @returns {void}
   */
  function appendText(parent, text) {
    if (!text) return;
    parent.appendChild(document.createTextNode(text));
  }

  /**
   * Append the blinking cursor at the end of a block element: descend along the lastChild chain to the deepest leaf
   * node and append there, keeping the cursor right after the last visible piece of content (streaming experience).
   * hr has no content and no place for the cursor; when the last block is a horizontal rule it is skipped (the cursor
   * naturally returns once the next block is rendered).
   * @param {Element} block block element (paragraph / heading / list / table / code block / blockquote etc.)
   * @returns {void}
   */
  function appendCursor(block) {
    if (block.tagName === 'HR') return;
    var cur = block;
    while (cur.lastChild && cur.lastChild.nodeType === 1) cur = cur.lastChild;
    var cursor = document.createElement('span');
    cursor.className = 'md-cursor';
    cursor.textContent = '▍';
    cur.appendChild(cursor);
  }

  SSC.Markdown = MD;
})();
