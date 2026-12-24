import { readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";

import { advisory, allow, block } from "../../core/policy-result.mjs";

export const HOST_PRESSURE_GATE_ID = "machine.host-pressure";
export const HOST_PRESSURE_ADVISORY_ID = "machine.host-pressure-advisory";

const RESOURCE_INTENSIVE = /(?:\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|test|typecheck|dev)\b|\bnext\s+(?:build|dev)\b|\btsc\b|\bpytest\b|\bcargo\s+(?:build|test)\b|\bxcodebuild\b|\bdocker\s+(?:build|compose)\b)/i;
const PURE_REMOTE_SSH = /^ssh(?:\s+-o\s+(?:ConnectTimeout=\d+|BatchMode=yes))*\s+[A-Za-z0-9._@-]+\s+'[^']*'$/s;
// O bloqueio diz o que fazer: sem isso, os agentes tentavam variações do mesmo comando e um
// override que não existe (628–715 bloqueios em 10 dias, retro de 06/11/2026). Não há override.
const OFFLOAD_HINT = "no local override exists; offload it to a VPS: NPM_SCRIPT=\"test -- <files>\" ~/.claude/skills/typecheck-vps/run.sh (any npm script works in NPM_SCRIPT)";

// Mensagem a worker do Orca (`orca orchestration send|reply|worker-start`) só carrega TEXTO: citar "npm run test" ou "typecheck"
// no corpo não executa nada (retro 20/11/2026: o bloqueio barrava a spec de um worker). Só vale para o texto literal: com
// substituição de comando, crase, ou separador fora das aspas, o comando inteiro volta a ser avaliado como antes.
const ORCHESTRATION_MESSAGE = /^\s*(?:rtk\s+)?orca\s+orchestration\s+(?:send|reply|worker-start)\b/;
const QUOTED_LITERAL = /"(?:[^"\\]|\\.)*"|'[^']*'/gs;

export function isOrchestrationMessageText(subject) {
  if (!ORCHESTRATION_MESSAGE.test(subject)) return false;
  if (/\$\(|`/.test(subject)) return false;
  return !/[;&|\n]/.test(subject.replace(QUOTED_LITERAL, '""'));
}

// Script chamado pelo comando (24/12/2026): suíte rodada por `bash x.sh` passava porque só o texto do comando era lido.
// A mesma RESOURCE_INTENSIVE vale para o que o script EXECUTA aqui: comentário, texto entre aspas, corpo de heredoc e
// comando de ssh/echo/printf ficam de fora (sem isso o próprio gate remoto seria bloqueado). Só 1 nível; script
// ilegível, inexistente, binário ou grande demais não bloqueia.
const SCRIPT_MAX_BYTES = 512 * 1024;
const SCRIPT_MAX_FILES = 8;
const SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
const NOT_LOCAL_HEADS = new Set(["ssh", "echo", "printf", "[", "test", "for", "case", "grep", "rg", "pgrep", "pkill", "which", "type"]);
const WRAPPERS = new Set(["!", "{", "}", "if", "then", "elif", "else", "do", "while", "until", "time", "nohup", "nice", "timeout", "gtimeout", "env", "command", "exec", "builtin", "sudo", "stdbuf", "setsid", "caffeinate", "rtk", "proxy"]);
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s;
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const VALUE_OPTIONS = new Set(["--prefix", "--cwd", "--dir", "-C", "--filter", "-F", "--workspace", "-p", "--package"]);
const PROTECTED_FILE =/(?:^|\/)\.env[^/]*$|\.(?:pem|key|p12|pfx)$/i;
// Só o 1º ramo interessa; comentário e string vêm como ramos para serem consumidos (chamada citada dentro deles não executa).
const CHILD_CALL = /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1(?:\s*,\s*\[([^\]]*)\])?|\/\/.*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|`(?:\\.|[^`\\])*`?/g;

const basename = (path) => path.slice(path.lastIndexOf("/") + 1);

function headIndex(words) {
  let wrapped = false;
  for (let k = 0; k < words.length; k += 1) {
    const value = words[k].v;
    if (ASSIGNMENT.test(value)) continue;
    if (WRAPPERS.has(basename(value))) { wrapped = true; continue; }
    if (wrapped && (value.startsWith("-") || /^\d+(?:\.\d+)?[smhd]?$/.test(value))) continue;
    return k;
  }
  return -1;
}

// Quebra um texto de shell em comandos simples (listas de palavras). Não executa nem expande nada.
function shellSegments(source) {
  const segments = [];
  const heredocs = [];
  let i = 0;

  function skipHeredocBodies() {
    for (const { delimiter, dash } of heredocs.splice(0)) {
      while (i < source.length) {
        const newline = source.indexOf("\n", i);
        const stop = newline < 0 ? source.length : newline;
        const line = source.slice(i, stop);
        i = stop + 1;
        if ((dash ? line.replace(/^\t+/, "") : line) === delimiter) break;
      }
    }
  }

  function balanced(open, close) {
    let level = 0;
    const start = i;
    while (i < source.length) {
      if (source[i] === open) level += 1;
      else if (source[i] === close && (level -= 1) === 0) { i += 1; break; }
      i += 1;
    }
    return source.slice(start, i);
  }

  function substitution(c, depth) {
    if (depth > 8) return false;
    if (c === "`") { i += 1; scan("`", depth + 1); return true; }
    if (c === "$" && source[i + 1] === "(" && source[i + 2] !== "(") { i += 2; scan(")", depth + 1); return true; }
    return false;
  }

  function doubleQuoted(word, depth) {
    while (i < source.length) {
      const c = source[i];
      if (c === "\"") { i += 1; return; }
      if (c === "\\") { word.v += source[i + 1] ?? ""; i += 2; continue; }
      if (substitution(c, depth)) continue;
      word.v += c;
      i += 1;
    }
  }

  function scan(closer, depth) {
    let words = [];
    let word = null;
    let redirect = null;
    let parens = 0;
    let cases = 0;
    let patternStart = segments.length;
    const current = () => (word ??= { v: "", q: false });
    const push = () => {
      if (!word) return;
      if (redirect) word.redirect = redirect;
      redirect = null;
      words.push(word);
      if (word.v === "esac" && words.length === 1 && cases > 0) cases -= 1;
      const opensCase = word.v === "in" && words[headIndex(words)]?.v === "case";
      word = null;
      if (opensCase) { segments.push(words); words = []; cases += 1; patternStart = segments.length; }
    };
    const end = () => { push(); if (words.length) segments.push(words); words = []; redirect = null; };

    while (i < source.length) {
      const c = source[i];
      const next = source[i + 1];
      if (c === closer && !(closer === ")" && (parens > 0 || cases > 0))) { i += 1; end(); return; }
      // Padrão de `case` e conteúdo de `[[ ]]` não são comando.
      if (c === ")" && parens === 0 && cases > 0) { word = null; words = []; segments.length = patternStart; i += 1; continue; }
      if (c === "[" && next === "[" && !word && headIndex(words) < 0) { const close = source.indexOf("]]", i + 2); i = close < 0 ? source.length : close + 2; continue; }
      if (c === "\\") { if (next !== "\n") current().v += next ?? ""; i += 2; continue; }
      if (c === "'" || (c === "$" && next === "'")) {
        const ansi = c === "$";
        const target = current();
        let j = i + (ansi ? 2 : 1);
        const start = j;
        while (j < source.length && source[j] !== "'") j += ansi && source[j] === "\\" ? 2 : 1;
        target.v += source.slice(start, j);
        target.q = true;
        i = j + 1;
        continue;
      }
      if (c === "\"") { i += 1; const target = current(); target.q = true; doubleQuoted(target, depth); continue; }
      if (c === "$" && next === "(" && source[i + 2] === "(") { i += 1; const target = current(); target.v += `$${balanced("(", ")")}`; continue; }
      if (c === "$" && next === "{") { i += 1; const target = current(); target.v += `$${balanced("{", "}")}`; continue; }
      if (substitution(c, depth)) { current().v += "$_"; continue; }
      if (c === "#" && !word) { const newline = source.indexOf("\n", i); i = newline < 0 ? source.length : newline; continue; }
      if (c === "(" && next === "(" && !word) { balanced("(", ")"); continue; }
      if (c === "(" && word?.v.endsWith("=")) { balanced("(", ")"); continue; }
      if (c === "<" && next === "<" && source[i + 2] !== "<") {
        const match = /^<<(-?)[ \t]*(?:\\|(["']))?([A-Za-z_][A-Za-z0-9_.-]*)\2?/.exec(source.slice(i, i + 200));
        if (match) {
          push();
          const head = headIndex(words);
          const feedsLocalShell = head >= 0 && SHELLS.has(basename(words[head].v));
          if (!feedsLocalShell) heredocs.push({ delimiter: match[3], dash: match[1] === "-" });
          i += match[0].length;
          continue;
        }
      }
      if (c === "<" || c === ">" || (c === "&" && next === ">")) {
        if (word && /^\d+$/.test(word.v)) word = null;
        push();
        redirect = c;
        i += 1;
        while (source[i] === "<" || source[i] === ">" || source[i] === "&" || source[i] === "|") i += 1;
        continue;
      }
      if (c === "\n") { end(); i += 1; skipHeredocBodies(); continue; }
      if (c === ";" || c === "&" || c === "|" || c === "(" || c === ")") {
        if (c === "(") parens += 1;
        if (c === ")") parens -= 1;
        end();
        i += 1;
        if (c === ";" && (next === ";" || next === "&")) { i += 1; patternStart = segments.length; }
        continue;
      }
      if (c === " " || c === "\t" || c === "\r") { push(); i += 1; continue; }
      current().v += c;
      i += 1;
    }
    end();
  }

  scan(null, 0);
  return segments;
}

// `vitest` em posição de comando: direto, por caminho, por `node …/vitest.mjs`, npx/bunx ou exec do gerenciador.
function runsVitest(words, head) {
  const runner = basename(words[head].v);
  const skipOptions = (from) => {
    let k = from;
    while (k < words.length && words[k].v.startsWith("-")) {
      k += VALUE_OPTIONS.has(words[k].v) || (runner === "npm" && words[k].v === "-w") ? 2 : 1;
    }
    return k;
  };
  let at = head;
  if (runner === "npx" || runner === "bunx" || runner === "node" || PACKAGE_MANAGERS.has(runner)) {
    at = skipOptions(head + 1);
    if (PACKAGE_MANAGERS.has(runner)) {
      const sub = words[at]?.v;
      if (["exec", "x", "dlx", "run"].includes(sub)) at = skipOptions(at + 1);
      else if (runner === "yarn" && sub === "workspace") at = skipOptions(at + 2);
      else if (runner === "npm") return false;
    }
  }
  const target = basename(words[at]?.v ?? "");
  if (!(runner === "node" ? /^vitest(?:\.m?js)?$/ : /^vitest(?:@[^/]*)?$/).test(target)) return false;
  return !words.slice(at + 1).some((word) => /^(?:-v|-h|--version|--help)$/.test(word.v));
}

const runsHeavyInScript = (words, head) => runsVitest(words, head)
  || RESOURCE_INTENSIVE.test(words.map((word) => (word.q && /\s/.test(word.v) ? "\"\"" : word.v)).join(" "));

function shellRunsHeavy(code, matches = runsHeavyInScript) {
  return shellSegments(code).some((segment) => {
    const words = segment.filter((word) => !word.redirect);
    const head = headIndex(words);
    if (head < 0) return false;
    const name = basename(words[head].v);
    if (NOT_LOCAL_HEADS.has(name)) return false;
    if (words.slice(0, head).some((word, k) => word.v === "command" && /^-[vV]$/.test(words[k + 1].v))) return false;
    if (name === "eval") return shellRunsHeavy(words.slice(head + 1).map((word) => word.v).join(" "), matches);
    if (SHELLS.has(name)) {
      const flag = words.findIndex((word, k) => k > head && /^-[a-z]*c$/.test(word.v));
      if (flag > 0 && words[flag + 1]) return shellRunsHeavy(words[flag + 1].v, matches);
    }
    return matches(words, head);
  });
}

// Comando digitado: `vitest` não entra na RESOURCE_INTENSIVE porque ela lê o texto cru (pegaria `rg vitest`).
function typesVitest(command) {
  try {
    return command.includes("vitest") && shellRunsHeavy(command, runsVitest);
  } catch {
    return false;
  }
}

function nodeRunsHeavy(code) {
  if (!code.includes("child_process")) return false;
  return [...code.matchAll(CHILD_CALL)].some((call) => {
    if (call[2] === undefined) return false;
    const args = [...(call[3] ?? "").matchAll(/["'`]([^"'`]*)["'`]/g)].map((arg) => arg[1]);
    return shellRunsHeavy([call[2], ...args].join(" "));
  });
}

// Scripts que o comando manda rodar: `bash|sh|zsh x`, `source x`, `node x.mjs`, `./x` e caminho direto.
function invokedScripts(command, cwd, depth = 0) {
  const found = [];
  const vars = new Map([["HOME", homedir()], ["PWD", cwd], ["TMPDIR", tmpdir()]]);
  let dir = cwd;
  const expand = (value) => {
    const expanded = value
      .replace(/^~(?=\/|$)/, vars.get("HOME"))
      .replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (all, braced, bare) => vars.get(braced ?? bare) ?? all);
    return expanded.includes("$") ? null : expanded;
  };
  const add = (word, kind) => {
    const path = word && expand(word.v);
    if (path) found.push({ path: resolve(dir, path), kind });
  };

  for (const segment of shellSegments(command)) {
    const words = segment.filter((word) => !word.redirect);
    const head = headIndex(words);
    if (head < 0 || words[head].v === "export") {
      for (const word of words) {
        const assignment = ASSIGNMENT.exec(word.v);
        const value = assignment && expand(assignment[2]);
        if (assignment && value !== null) vars.set(assignment[1], value);
      }
      continue;
    }
    const name = basename(words[head].v);
    const args = words.slice(head + 1);
    if (name === "cd") {
      const target = args[0] && expand(args[0].v);
      if (target) dir = resolve(dir, target);
    } else if (SHELLS.has(name)) {
      let script = null;
      for (let k = 0; k < args.length; k += 1) {
        const value = args[k].v;
        if (/^-[a-z]*c$/.test(value)) {
          if (depth < 2 && args[k + 1]) found.push(...invokedScripts(args[k + 1].v, dir, depth + 1));
          script = undefined;
          break;
        }
        if (/^[-+][a-zA-Z]*[oO]$/.test(value)) { k += 1; continue; } // `-euo pipefail`
        if (/^-[a-z]*n[a-z]*$/.test(value)) { script = undefined; break; } // `bash -n` só confere a sintaxe
        if (value.startsWith("-")) continue;
        script = args[k];
        break;
      }
      if (script === null) script = segment.find((word) => word.redirect === "<");
      add(script, "shell");
    } else if (name === "source" || name === ".") {
      add(args[0], "shell");
    } else if (name === "node") {
      if (!args.some((word) => /^(?:-e|-p|-c|--check)$/.test(word.v))) add(args.find((word) => !word.v.startsWith("-")), "node");
    } else if (words[head].v.includes("/")) {
      add(words[head], "direct");
    }
  }
  return found;
}

function scriptRunsHeavy({ path, kind }) {
  try {
    if (PROTECTED_FILE.test(path)) return false;
    const info = statSync(path);
    if (!info.isFile() || info.size > SCRIPT_MAX_BYTES) return false;
    const code = readFileSync(path, "utf8");
    if (code.includes("\0")) return false;
    const shebang = code.startsWith("#!") ? code.slice(0, code.indexOf("\n") + 1 || code.length) : "";
    let language = kind;
    if (kind === "direct") {
      if (!shebang || /\b(?:bash|sh|zsh|dash)\b/.test(shebang)) language = "shell";
      else if (/\bnode\b/.test(shebang)) language = "node";
      else return false;
    }
    return language === "node" ? nodeRunsHeavy(code) : shellRunsHeavy(code);
  } catch {
    return false;
  }
}

export function runsHeavyScript(command, cwd) {
  try {
    return invokedScripts(command, cwd).slice(0, SCRIPT_MAX_FILES).some(scriptRunsHeavy);
  } catch {
    return false;
  }
}

export function requiresHostPressureEvidence(invocation) {
  return invocation.subjectKind === "command"
    && !PURE_REMOTE_SSH.test(invocation.subject.trim())
    && !isOrchestrationMessageText(invocation.subject)
    && (RESOURCE_INTENSIVE.test(invocation.subject)
      || typesVitest(invocation.subject)
      || runsHeavyScript(invocation.subject, invocation.cwd));
}

function validEvidence(evidence) {
  return evidence
    && evidence.ok === true
    && Number.isFinite(evidence.availableMemoryPercent)
    && evidence.availableMemoryPercent >= 0
    && Number.isFinite(evidence.loadAverage1m)
    && evidence.loadAverage1m >= 0
    && Number.isInteger(evidence.cpuCount)
    && evidence.cpuCount > 0;
}

export function evaluateHostPressure(invocation, evidence, { trustedOverrides = new Set() } = {}) {
  if (!requiresHostPressureEvidence(invocation)) {
    return [allow(HOST_PRESSURE_GATE_ID)];
  }
  if (trustedOverrides.has(HOST_PRESSURE_GATE_ID)) {
    return [allow(HOST_PRESSURE_GATE_ID, "trusted override supplied out of band")];
  }
  if (!validEvidence(evidence)) {
    return [
      block(HOST_PRESSURE_GATE_ID, `host pressure evidence is unavailable; ${OFFLOAD_HINT}`),
      advisory(HOST_PRESSURE_ADVISORY_ID, "host pressure could not be measured"),
    ];
  }
  const loadPerCpu = evidence.loadAverage1m / evidence.cpuCount;
  if (evidence.availableMemoryPercent < 6 && loadPerCpu > 2) {
    const typed = RESOURCE_INTENSIVE.test(invocation.subject) || typesVitest(invocation.subject);
    const where = typed ? "" : " (heavy command inside a script this command runs)";
    return [
      block(HOST_PRESSURE_GATE_ID, `host pressure is above the safe execution threshold${where}; ${OFFLOAD_HINT}`),
      advisory(HOST_PRESSURE_ADVISORY_ID, "defer resource-intensive work until host pressure falls, or offload it to a VPS"),
    ];
  }
  if (evidence.availableMemoryPercent < 12 || loadPerCpu > 1.5) {
    return [
      allow(HOST_PRESSURE_GATE_ID),
      advisory(HOST_PRESSURE_ADVISORY_ID, "host pressure is elevated; prefer a lighter validation path or offload to a VPS: NPM_SCRIPT=\"test -- <files>\" ~/.claude/skills/typecheck-vps/run.sh"),
    ];
  }
  return [allow(HOST_PRESSURE_GATE_ID)];
}
