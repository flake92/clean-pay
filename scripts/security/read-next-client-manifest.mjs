// The generated Turbopack 16.5.1 wrapper is executable JavaScript, but this
// reader accepts only its bounded declarative subset. No image bytes execute.
const FACTORIES = 'const e = (id, chunks, async = false) => ({ id, name: "*", chunks, async }), n = (id, chunks, async) => ({ "*": e(id, chunks, async) });';
const RUNS = "const r = (...a) => { const parts = []; for (let i = 0; i < a.length; i += 2) parts.push(s.slice(a[i], a[i] + a[i + 1])); return parts.length === 1 ? parts[0] : [].concat(...parts); };";
const NEW_ASSIGNMENT = "(globalThis.__RSC_MANIFEST ??= {})[";
const MAX_STRING_TABLE_SIZE = 65_536;
const MAX_CHUNKS = 4_096;
const MAX_VALUES = 1_000_000;

export function readTurbopackClientManifest(lines) {
  function reject() {
    throw new Error("Unsupported Turbopack client-reference manifest.");
  }
  if (lines[0] !== "(() => {" || lines.at(-1) !== "})();"
    || lines.length < 5 || lines.length > 1_032) reject();

  const prefixes = [];
  let strings;
  let lists;
  let hasRuns = false;
  let remaining = MAX_VALUES;
  let cursor = 1;
  if (lines[cursor]?.startsWith("const p")) {
    const declaration = lines[cursor++];
    const prefix = /p([0-9]{1,4}) = ("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*")(, |;)/y;
    let offset = "const ".length;
    do {
      prefix.lastIndex = offset;
      const match = prefix.exec(declaration);
      if (!match || match[1] !== String(prefixes.length)) reject();
      prefixes.push(readExpression(match[2], "literal"));
      offset = prefix.lastIndex;
      if (match[3] === ";") {
        if (offset !== declaration.length) reject();
        break;
      }
    } while (true);
  }
  if (lines[cursor]?.startsWith("const s = ")) {
    strings = readDeclaration(lines[cursor++], "s", "strings");
    if (!Array.isArray(strings) || strings.length > MAX_STRING_TABLE_SIZE
      || !strings.every((item) => typeof item === "string")) reject();
  }
  if (lines[cursor] === RUNS) {
    if (!strings) reject();
    hasRuns = true;
    cursor++;
  }
  if (lines[cursor]?.startsWith("const l = ")) {
    lists = readDeclaration(lines[cursor++], "l", "lists");
    if (!Array.isArray(lists) || lists.length > MAX_STRING_TABLE_SIZE
      || !lists.every((item) => Array.isArray(item) && item.length <= MAX_CHUNKS)) reject();
  }
  if (lines[cursor++] !== FACTORIES || !lines[cursor]?.startsWith("const m = ")
    || cursor !== lines.length - 3) reject();
  const value = readDeclaration(lines[cursor++], "m", "manifest");
  const assignment = lines[cursor];
  if (!assignment.startsWith(NEW_ASSIGNMENT) || !assignment.endsWith("] = m;")) reject();
  const route = readExpression(assignment.slice(NEW_ASSIGNMENT.length, -"] = m;".length), "literal");
  return { route, value };

  function readDeclaration(line, name, mode) {
    const lead = "const " + name + " = ";
    if (!line.startsWith(lead) || !line.endsWith(";")) reject();
    return readExpression(line.slice(lead.length, -1), mode);
  }

  function readExpression(input, mode) {
    let pos = 0;
    const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|[a-z][a-zA-Z0-9]*|!0|[+:[\]{},()]/y;
    let look;
    function peek() {
      if (look !== undefined) return look;
      while (input[pos] === " " || input[pos] === "\t") pos++;
      if (pos === input.length) return "";
      token.lastIndex = pos;
      const match = token.exec(input);
      if (!match) reject();
      return look = match[0];
    }
    function take() {
      const current = peek();
      pos += current.length;
      look = undefined;
      return current;
    }
    function need(expected) {
      if (take() !== expected) reject();
    }
    function sequence(closer, depth, limit) {
      const out = [];
      if (peek() !== closer) {
        do {
          if (out.length >= limit) reject();
          out.push(expr(depth));
          if (peek() !== ",") break;
          take();
        } while (true);
      }
      need(closer);
      return out;
    }
    function expr(depth) {
      if (--remaining < 0 || depth > 48) reject();
      const t = take();
      if (t[0] === '"') return JSON.parse(t);
      if (t === "true" || t === "!0") return true;
      if (t === "false") return false;
      if (t === "null") return null;
      if (/^-?[0-9]/.test(t)) {
        const value = Number(t);
        if (!Number.isFinite(value)) reject();
        return value;
      }
      if (mode === "literal") reject();
      if (t === "[") return sequence("]", depth + 1, MAX_STRING_TABLE_SIZE);
      if (t === "{") {
        const value = Object.create(null);
        if (peek() !== "}") {
          do {
            const keyToken = take();
            if (keyToken[0] !== '"') reject();
            const key = JSON.parse(keyToken);
            if (Object.hasOwn(value, key)) reject();
            need(":");
            value[key] = expr(depth + 1);
            if (peek() !== ",") break;
            take();
          } while (true);
        }
        need("}");
        return value;
      }
      if (mode === "strings" && /^p(?:0|[1-9][0-9]{0,3})$/.test(t)) {
        const prefix = prefixes[Number(t.slice(1))];
        need("+");
        const suffix = take();
        if (prefix === undefined || suffix[0] !== '"') reject();
        return prefix + JSON.parse(suffix);
      }
      if ((t === "s" && (mode === "lists" || mode === "manifest"))
        || (t === "l" && mode === "manifest")) {
        const table = t === "s" ? strings : lists;
        need("[");
        const index = take();
        need("]");
        if (!/^(?:0|[1-9][0-9]*)$/.test(index) || !table || Number(index) >= table.length) reject();
        return table[Number(index)];
      }
      if (t === "r" && hasRuns && (mode === "lists" || mode === "manifest")) {
        need("(");
        const args = sequence(")", depth + 1, MAX_CHUNKS * 2);
        if (args.length === 0 || args.length % 2 !== 0) reject();
        const result = [];
        for (let i = 0; i < args.length; i += 2) {
          const [start, count] = [args[i], args[i + 1]];
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0
            || count < 1 || start + count > strings.length
            || result.length + count > MAX_CHUNKS || (remaining -= count) < 0) reject();
          for (let j = start; j < start + count; j++) result.push(strings[j]);
        }
        return result;
      }
      if ((t === "e" || t === "n") && mode === "manifest") {
        need("(");
        const args = sequence(")", depth + 1, 3);
        const [id, chunks, async = false] = args;
        if (args.length < 2 || !(typeof id === "string" || Number.isSafeInteger(id))
          || !Array.isArray(chunks) || chunks.length > MAX_CHUNKS || typeof async !== "boolean") {
          reject();
        }
        const entry = { id, name: "*", chunks, async };
        return t === "e" ? entry : { "*": entry };
      }
      reject();
    }
    const value = expr(0);
    if (peek() !== "") reject();
    return value;
  }
}
