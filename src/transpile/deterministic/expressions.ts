// ---------------------------------------------------------------------------
// Deterministic n8n expression resolver.
//
// Translates the common subset of n8n expressions (={{ ... }}) into plain
// JavaScript that runs against a `pick(obj, path)` helper (safe deep access,
// undefined when a segment is missing — close to n8n semantics).
//
// Supported:
//   $json, $json.a.b, $json["a b"], $json.items[0].name
//   $input.first().json[.path], $input.last().json, $input.all()[n].json
//   $node["Name"].json[.path], $node.Name.json, $('Name').first().json[.path]
//   $now / $today (+ .toISO() -> .toISOString())
//   $env.VAR -> process.env.VAR
//   Multiple {{ }} blocks mixed with literal text -> template literal.
//
// Anything else (helpers, jmespath, $vars, method calls on data, nested
// backticks, unknown node references) is reported unresolvable and the caller
// falls back to annotation/LLM. Pure function: no I/O, no LLM.
// ---------------------------------------------------------------------------

export interface ExprContext {
  /** JS variable holding the current node's input data (e.g. "data"). */
  dataVar: string;
  /** n8n node name -> JS variable holding that node's output object. */
  nodeOutputs: Map<string, string>;
}

export interface ResolvedExpression {
  /** JavaScript snippet evaluating to the expression's value. */
  js: string;
  /** False when at least one {{ }} block could not be resolved. */
  complete: boolean;
  /** Inner snippets that failed resolution (empty when complete). */
  unresolvable: string[];
}

/** True for n8n expression strings: value starts with "=" (after trim). */
export function isN8nExpression(value: unknown): value is string {
  return typeof value === "string" && value.trimStart().startsWith("=");
}

/** JS-safe variable name for a node's output snapshot: "out_<sanitized>". */
export function varNameForNode(nodeName: string): string {
  const s = nodeName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return `out_${s || "node"}`;
}

// ---------------------------------------------------------------------------
// Path handling
// ---------------------------------------------------------------------------

type PathSegment = string | number;

/**
 * Parse a property path suffix like `.a.b[0]["c d"]` into segments.
 * Returns null when the suffix contains something we do not understand.
 */
function parsePathSuffix(suffix: string): PathSegment[] | null {
  const segs: PathSegment[] = [];
  let i = 0;
  while (i < suffix.length) {
    const ch = suffix[i];
    if (ch === ".") {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(suffix.slice(i + 1));
      if (!m) return null;
      segs.push(m[0]);
      i += 1 + m[0].length;
    } else if (ch === "[") {
      const dq = /^"\s*((?:[^"\\]|\\.)*)"\s*\]/.exec(suffix.slice(i + 1));
      const sq = /^'\s*((?:[^'\\]|\\.)*)'\s*\]/.exec(suffix.slice(i + 1));
      const num = /^\s*(\d+)\s*\]/.exec(suffix.slice(i + 1));
      if (dq) {
        segs.push(dq[1]!);
        i += 1 + dq[0].length;
      } else if (sq) {
        segs.push(sq[1]!);
        i += 1 + sq[0].length;
      } else if (num) {
        segs.push(Number(num[1]));
        i += 1 + num[0].length;
      } else {
        return null;
      }
    } else {
      return null;
    }
  }
  return segs;
}

function pickCall(varName: string, segs: PathSegment[]): string {
  if (segs.length === 0) return varName;
  return `pick(${varName}, [${segs.map((s) => JSON.stringify(s)).join(", ")}])`;
}

// ---------------------------------------------------------------------------
// {{ }} block splitting (brace-aware, string-aware)
// ---------------------------------------------------------------------------

interface Segment {
  kind: "literal" | "code";
  text: string;
}

/** Split an expression body into literal/code segments on {{ ... }} blocks. */
function splitBlocks(body: string): Segment[] | null {
  const segs: Segment[] = [];
  let i = 0;
  let lit = "";
  while (i < body.length) {
    if (body.startsWith("{{", i)) {
      if (lit.length > 0) {
        segs.push({ kind: "literal", text: lit });
        lit = "";
      }
      let depth = 1;
      let j = i + 2;
      let inStr: string | null = null;
      while (j < body.length && depth > 0) {
        const c = body[j]!;
        if (inStr !== null) {
          if (c === "\\") {
            j += 2;
            continue;
          }
          if (c === inStr) inStr = null;
          j++;
          continue;
        }
        if (c === '"' || c === "'" || c === "`") {
          inStr = c;
          j++;
          continue;
        }
        if (body.startsWith("{{", j)) {
          depth++;
          j += 2;
          continue;
        }
        if (body.startsWith("}}", j)) {
          depth--;
          j += 2;
          continue;
        }
        j++;
      }
      if (depth !== 0) return null; // unbalanced
      segs.push({ kind: "code", text: body.slice(i + 2, j - 2) });
      i = j;
    } else {
      lit += body[i];
      i++;
    }
  }
  if (lit.length > 0) segs.push({ kind: "literal", text: lit });
  return segs;
}

// ---------------------------------------------------------------------------
// Inner-code rewriting
// ---------------------------------------------------------------------------

const QUOTED_NAME = `(?:"((?:[^"\\\\]|\\\\.)*)"|'((?:[^'\\\\]|\\\\.)*)'|([A-Za-z_$][A-Za-z0-9_$]*))`;

function expandDataTokens(src: string, ctx: ExprContext): string | null {
  const tokenRe = /__INPUT__|__NODEOUT_([A-Za-z0-9_]+)__/g;
  let result = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(src)) !== null) {
    result += src.slice(last, m.index);
    const varName = m[0] === "__INPUT__" ? ctx.dataVar : m[1]!;
    let cursor = m.index + m[0].length;

    // Optional .first() / .last()
    const flM = /^\s*\.\s*(first|last)\s*\(\s*\)/.exec(src.slice(cursor));
    if (flM) cursor += flM[0].length;

    // Optional .json
    const jsonM = /^\s*\.\s*json(?![\w$])/.exec(src.slice(cursor));
    if (jsonM) cursor += jsonM[0].length;

    // Property path suffix (may be empty)
    const rest = src.slice(cursor);
    const pathM =
      /^((?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d+)\])*)/.exec(
        rest
      );
    const rawSuffix = pathM ? pathM[1]! : "";
    const after = rest.slice(rawSuffix.length);
    // A directly following "(" means the "property" was a method call;
    // a following "." or "[" means our suffix match was partial.
    if (/^\s*\(/.test(after) || /^[.[]/.test(after)) return null;
    const segs = parsePathSuffix(rawSuffix.replace(/\s+/g, ""));
    if (segs === null) return null;

    result += pickCall(varName, segs);
    last = cursor + rawSuffix.length;
    tokenRe.lastIndex = last;
  }
  result += src.slice(last);
  return result;
}

/**
 * Rewrite one {{ }} inner snippet to JS. Returns null when it contains
 * constructs outside the supported subset.
 */
function resolveInner(code: string, ctx: ExprContext): string | null {
  let out = code.trim();
  if (out.length === 0) return null;

  // $node["Name"] / $node['Name'] / $node.Name
  out = out.replace(
    new RegExp(`\\$node(?:\\[${QUOTED_NAME}\\]|\\.([A-Za-z_$][\\w$]*))`, "g"),
    (
      _m: string,
      q1: string | undefined,
      q2: string | undefined,
      q3: string | undefined,
      dot: string | undefined
    ) => {
      const name = q1 ?? q2 ?? q3 ?? dot ?? "";
      const v = ctx.nodeOutputs.get(name);
      return v !== undefined ? `__NODEOUT_${v}__` : "__UNKNOWN_NODE__";
    }
  );
  // $('Name') / $("Name")
  out = out.replace(
    new RegExp(`\\$\\(\\s*${QUOTED_NAME}\\s*\\)`, "g"),
    (_m: string, q1: string | undefined, q2: string | undefined, q3: string | undefined) => {
      const name = q1 ?? q2 ?? q3 ?? "";
      const v = ctx.nodeOutputs.get(name);
      return v !== undefined ? `__NODEOUT_${v}__` : "__UNKNOWN_NODE__";
    }
  );
  if (out.includes("__UNKNOWN_NODE__")) return null;

  // $input, $input.first(), $input.last(), $input.all()[n]
  out = out.replace(
    /\$input(\s*\.\s*(first|last)\s*\(\s*\)|\s*\.\s*all\s*\(\s*\)(\s*\[\s*\d+\s*\])?)?/g,
    "__INPUT__"
  );

  const expanded = expandDataTokens(out, ctx);
  if (expanded === null) return null;
  out = expanded;

  // $json<path>
  out = out.replace(
    /\$json((?:\.[A-Za-z_$][\w$]*|\["(?:[^"\\]|\\.)*"\]|\['(?:[^'\\]|\\.)*'\]|\[\d+\])*)/g,
    (m: string, suffix: string, offset: number, whole: string) => {
      const segs = parsePathSuffix(suffix);
      if (segs === null) return "__BAD_PATH__";
      // A "(" directly after the path means the path was a method call
      // (e.g. $json.items.map(...)) — outside the supported subset.
      if (/^\s*\(/.test(whole.slice(offset + m.length))) return "__BAD_CALL__";
      return pickCall(ctx.dataVar, segs);
    }
  );
  if (out.includes("__BAD_PATH__") || out.includes("__BAD_CALL__")) return null;

  // $now / $today
  out = out.replace(/\$now\b/g, "new Date()");
  out = out.replace(/\$today\b/g, "new Date()");
  out = out.replace(/\.toISO\(\)/g, ".toISOString()");

  // $env.VAR
  out = out.replace(/\$env\.([A-Za-z_][\w$]*)/g, "process.env.$1");

  // Reject anything still referencing $-identifiers or unsafe constructs.
  if (/\$[A-Za-z_$]/.test(out)) return null;
  if (/`/.test(out)) return null; // would break template-literal assembly
  if (/\beval\s*\(/.test(out) || /\bFunction\s*\(/.test(out)) return null;

  return out;
}

// ---------------------------------------------------------------------------
// Public entry
// ---------------------------------------------------------------------------

type Part = { kind: "lit"; text: string } | { kind: "code"; js: string };

const escapeLiteral = (t: string): string =>
  t.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");

/**
 * Resolve an n8n expression string to JavaScript.
 * Returns null when the value is not an expression at all.
 * Otherwise returns { js, complete, unresolvable }.
 */
export function resolveExpression(
  value: string,
  ctx: ExprContext
): ResolvedExpression | null {
  if (!isN8nExpression(value)) return null;
  const body = value.trimStart().slice(1); // strip leading "="
  const trimmed = body.trim();

  // No {{ }} blocks at all: treat the whole body as raw JS (e.g. "=$json.foo").
  if (!trimmed.includes("{{")) {
    const inner = resolveInner(trimmed, ctx);
    if (inner === null) {
      return { js: "", complete: false, unresolvable: [trimmed] };
    }
    return { js: inner, complete: true, unresolvable: [] };
  }

  const segs = splitBlocks(trimmed);
  if (segs === null) {
    // Unbalanced braces - try as raw JS (e.g. "=$json.foo")
    const inner = resolveInner(trimmed, ctx);
    if (inner === null) {
      return { js: "", complete: false, unresolvable: [trimmed] };
    }
    return { js: inner, complete: true, unresolvable: [] };
  }

  const parts: Part[] = [];
  const unresolvable: string[] = [];
  let allLiteral = true;
  for (const s of segs) {
    if (s.kind === "literal") {
      parts.push({ kind: "lit", text: s.text });
    } else {
      allLiteral = false;
      const inner = resolveInner(s.text, ctx);
      if (inner === null) {
        unresolvable.push(s.text.trim());
        parts.push({ kind: "lit", text: "{{" + s.text + "}}" });
      } else {
        parts.push({ kind: "code", js: inner });
      }
    }
  }

  if (allLiteral) {
    return {
      js: JSON.stringify(parts.map((pt) => (pt.kind === "lit" ? pt.text : "")).join("")),
      complete: true,
      unresolvable: [],
    };
  }
  if (unresolvable.length > 0) {
    return { js: "", complete: false, unresolvable };
  }
  // Single code block and nothing else -> bare JS (no template literal)
  const nonEmpty = parts.filter((pt) => (pt.kind === "code" ? true : pt.text.length > 0));
  if (nonEmpty.length === 1 && nonEmpty[0]!.kind === "code") {
    const only = nonEmpty[0]! as { kind: "code"; js: string };
    return { js: only.js, complete: true, unresolvable: [] };
  }
  const tpl =
    "`" +
    parts
      .map((pt) => (pt.kind === "code" ? "${" + pt.js + "}" : escapeLiteral(pt.text)))
      .join("") +
    "`";
  return { js: tpl, complete: true, unresolvable: [] };
}
