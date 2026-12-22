/* Color JSON literals in SDK text without parsing or rewriting the report. */
(function () {
  'use strict';

  function tokenize(source, mode) {
    // Consume an unfinished string to the next line, so a truncated SDK dump
    // with many escapes is handled in one pass as well.
    const json = /("(?:\\[^\r\n]?|[^"\\\r\n])*(?:"|(?=[\r\n]|$)))|(?<![\w.+-])-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])|\b(?:true|false|null)\b/g;
    const pattern = mode === 'test' ? new RegExp(/#[^\r\n]*|/.source + json.source +
      /|\b(?:expect|table_list|default|not|any)\b/.source, 'g') : json;
    const tokens = [];
    let offset = 0;
    let match;
    while (tokens.length < 20000 && (match = pattern.exec(source))) {
      if (offset < match.index) tokens.push({ text: source.slice(offset, match.index) });
      let end = pattern.lastIndex;
      while (source[end] === ' ' || source[end] === '\t' || source[end] === '\r' || source[end] === '\n') end++;
      const value = match[0];
      let kind;
      if (match[1]) kind = value.endsWith('"') && source[end] === ':' ? 'key' : 'string';
      else if (value.startsWith('#')) kind = 'comment';
      else if (/^-?\d/.test(value)) kind = 'number';
      else kind = /^(?:true|false|null)$/.test(value) ? 'literal' : 'keyword';
      tokens.push({ kind, text: value });
      offset = pattern.lastIndex;
    }
    if (offset < source.length) tokens.push({ text: source.slice(offset) });
    return tokens;
  }

  function highlight(target, source, mode) {
    const doc = target.ownerDocument;
    const fragment = doc.createDocumentFragment();
    for (const token of tokenize(source, mode)) {
      if (!token.kind) {
        fragment.append(doc.createTextNode(token.text));
      } else {
        const span = doc.createElement('span');
        span.className = 'xp-output-' + token.kind;
        span.textContent = token.text;
        fragment.append(span);
      }
    }
    target.replaceChildren(fragment);
  }

  function jsonBlockEnd(source, start) {
    let depth = 0;
    let inString = false;
    for (let index = start; index < source.length; index++) {
      const char = source[index];
      if (inString) {
        if (char === '\\') index++;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (char === '{' || char === '[') depth++;
      else if ((char === '}' || char === ']') && --depth === 0) return index + 1;
    }
    return -1;
  }

  function indentCompactJson(json, indent, eol, limit) {
    let depth = 0;
    let inserted = 0;
    const newLine = () => {
      const spaces = 2 * Math.min(depth, 64);
      inserted += eol.length + indent.length + spaces;
      return inserted <= limit ? eol + indent + ' '.repeat(spaces) : '';
    };
    // Rewrite only inter-token whitespace, preserving numeric lexemes, escapes and repeated keys.
    const display = json.replace(/"(?:\\.|[^"\\])*"|\{[\t ]*\}|\[[\t ]*\]|[{}\[\],:]|[\t ]+/g, token => {
      if (token[0] === '"') return token;
      if (token === '{' || token === '[') { depth++; return token + newLine(); }
      if (token === '}' || token === ']') { depth--; return newLine() + token; }
      if (token === ',') return ',' + newLine();
      if (token === ':') return ++inserted <= limit ? ': ' : ':';
      if (token[0] === '{') return '{}';
      if (token[0] === '[') return '[]';
      return '';
    });
    return { display, inserted };
  }

  function formatFullTest(source) {
    // XP input and expect blocks may start on a new line after the directive.
    const startOfBlock = /^\uFEFF?([\t ]*)(?:(?:expect[\t ]*(?:not[\t ]*table_list|table_list|not|any|\d+)|table_list)\b[\t \r\n]*)?(?=[{\[])/gm;
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const parts = [];
    // A very long source indent or many levels can expand a small token stream substantially.
    let remaining = Math.min(1_000_000, Math.max(32_000, source.length));
    let copied = 0;
    let match;
    while ((match = startOfBlock.exec(source))) {
      const start = startOfBlock.lastIndex;
      const end = jsonBlockEnd(source, start);
      if (end === -1) break;
      startOfBlock.lastIndex = end;
      const json = source.slice(start, end);
      if (/[\r\n]/.test(json)) continue;
      try { JSON.parse(json); }
      catch { continue; } // Leave malformed or SDK-specific JSON visible as supplied.
      const indent = /[\r\n]/.test(match[0]) ? /[\t ]*$/.exec(match[0])[0] : match[1];
      const { display, inserted } = indentCompactJson(json, indent, eol, remaining);
      if (inserted > remaining) return source;
      remaining -= inserted;
      if (display === json) continue;
      parts.push(source.slice(copied, start), display);
      copied = end;
    }
    return parts.length ? parts.join('') + source.slice(copied) : source;
  }

  window.XpTestOutput = { tokenize, highlight, formatFullTest };
})();
