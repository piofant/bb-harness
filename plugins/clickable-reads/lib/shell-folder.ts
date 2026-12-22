// Which folder a shell command was in when it read a file, worked out from
// the `cd` steps in the command itself.
//
// Claude Code records no folder for its commands, and agents of every kind
// write `cd /dir && cat file`, so bb's "Read file" path is often relative to
// a folder only the command text names.
import path from "node:path";

interface Word {
  text: string;
  /** Holds $VAR, $(…) or `…`, so its value is unknown. */
  dynamic: boolean;
  /** Starts with a quote, so a leading ~ stays literal. */
  quoted: boolean;
}

type Token = { type: "word"; word: Word } | { type: "op"; op: string };

// Longest first, so `&&` wins over `&` and `>>` over `>`.
const OPERATORS = [
  "&&", "||", ";;", "|&", "&>>", "&>", ">>", ">&", "<<<", "<<-", "<<", "<&", ";", "|", "&", "(", ")", ">", "<",
];
const CONTROL_OPERATORS = new Set(["&&", "||", ";;", "|&", ";", "|", "&"]);
const PIPES = new Set(["|", "|&"]);

/**
 * Splits a shell command into words and operators (quotes, escapes, $(…),
 * line continuations); heredoc bodies are left out.
 */
export function tokenizeShell(command: string): Token[] {
  const tokens: Token[] = [];
  let text = "";
  let dynamic = false;
  let quoted = false;
  let inWord = false;
  // Heredocs whose delimiter word comes next, and those whose body starts
  // on the next line.
  let heredocOperator: string | null = null;
  const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
  const startWord = (byQuote: boolean) => {
    if (!inWord) quoted = byQuote;
    inWord = true;
  };
  const flush = () => {
    if (inWord) {
      tokens.push({ type: "word", word: { text, dynamic, quoted } });
      if (heredocOperator !== null) {
        heredocs.push({ delimiter: text, stripTabs: heredocOperator === "<<-" });
        heredocOperator = null;
      }
    }
    text = "";
    dynamic = false;
    quoted = false;
    inWord = false;
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === "\n") {
      flush();
      tokens.push({ type: "op", op: ";" });
      i += 1;
      // Skip the bodies of heredocs opened on the line just ended.
      for (const heredoc of heredocs.splice(0)) {
        while (i < command.length) {
          const end = command.indexOf("\n", i);
          const stop = end === -1 ? command.length : end;
          const line = command.slice(i, stop);
          i = stop + 1;
          if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) break;
        }
      }
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      flush();
      i += 1;
    } else if (ch === "#" && !inWord) {
      while (i < command.length && command[i] !== "\n") i += 1;
    } else if (ch === "'") {
      startWord(true);
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end;
      text += command.slice(i + 1, stop);
      i = stop + 1;
    } else if (ch === '"') {
      startWord(true);
      i += 1;
      while (i < command.length && command[i] !== '"') {
        const c = command[i]!;
        if (c === "\\" && i + 1 < command.length && '"\\$`\n'.includes(command[i + 1]!)) {
          if (command[i + 1] !== "\n") text += command[i + 1];
          i += 2;
          continue;
        }
        if (c === "$" || c === "`") dynamic = true;
        text += c;
        i += 1;
      }
      i += 1;
    } else if (ch === "\\") {
      // A backslash before a newline joins the lines.
      if (command[i + 1] !== "\n") {
        startWord(false);
        if (i + 1 < command.length) text += command[i + 1];
      }
      i += 2;
    } else if (ch === "$" && command[i + 1] === "(") {
      startWord(false);
      dynamic = true;
      let depth = 0;
      let j = i + 1;
      for (; j < command.length; j += 1) {
        if (command[j] === "(") depth += 1;
        else if (command[j] === ")" && --depth === 0) break;
      }
      text += command.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "`") {
      startWord(false);
      dynamic = true;
      const end = command.indexOf("`", i + 1);
      const stop = end === -1 ? command.length : end + 1;
      text += command.slice(i, stop);
      i = stop;
    } else if (ch === "$") {
      startWord(false);
      dynamic = true;
      text += ch;
      i += 1;
    } else {
      const op = OPERATORS.find((candidate) => command.startsWith(candidate, i));
      if (op === undefined) {
        startWord(false);
        text += ch;
        i += 1;
      } else {
        flush();
        tokens.push({ type: "op", op });
        if (op === "<<" || op === "<<-") heredocOperator = op;
        i += op.length;
      }
    }
  }
  flush();
  return tokens;
}

type Item =
  | { type: "open" }
  | { type: "close" }
  | { type: "command"; words: Word[]; before: string | null; after: string | null };

/** Simple commands with the control operators around them, plus ( and ). */
function simpleCommands(tokens: readonly Token[]): Item[] {
  const items: Item[] = [];
  let words: Word[] = [];
  let before: string | null = null;
  let skipNext = false;
  const finish = (after: string | null) => {
    if (words.length > 0) items.push({ type: "command", words, before, after });
    words = [];
  };
  for (const token of tokens) {
    if (token.type === "word") {
      // A redirection's target is not an argument.
      if (skipNext) skipNext = false;
      else words.push(token.word);
      continue;
    }
    if (token.op === "(" || token.op === ")") {
      finish(null);
      items.push({ type: token.op === "(" ? "open" : "close" });
      before = null;
    } else if (CONTROL_OPERATORS.has(token.op)) {
      finish(token.op);
      before = token.op;
    } else {
      // A redirection; drop the fd number in front of it (2>, 1>&).
      const last = words[words.length - 1];
      if (last !== undefined && !last.dynamic && /^\d+$/.test(last.text)) words.pop();
      skipNext = true;
    }
  }
  finish(null);
  return items;
}

const HOME_VARIABLE = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/;

/**
 * A folder state: "" is the folder the command started in, any other
 * relative path is relative to it, an absolute path is final; null is unknown.
 */
type Folder = string | null;

function normalizeRelative(value: string): string {
  const normalized = path.posix.normalize(value).replace(/\/$/, "");
  return normalized === "." ? "" : normalized;
}

/** The folder after `cd <args>` from `state`. */
function cdTarget(args: readonly Word[], state: Folder, home: string | null): Folder {
  let target: Word | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.text === "--") {
      target = args[index + 1];
      break;
    }
    if (arg.text.startsWith("-") && arg.text !== "-") continue;
    target = arg;
    break;
  }
  if (target === undefined) return home;
  const value = target.text;
  if (target.dynamic) {
    const prefix = HOME_VARIABLE.exec(value);
    if (prefix === null || /[$`]/.test(value.slice(prefix[0].length))) return null;
    return home === null ? null : path.posix.join(home, value.slice(prefix[0].length));
  }
  if (value === "-" || value.length === 0) return null;
  if (!target.quoted && (value === "~" || value.startsWith("~/"))) {
    return home === null ? null : path.posix.join(home, value.slice(1));
  }
  if (!target.quoted && value.startsWith("~")) return null;
  if (value.startsWith("/")) return path.posix.normalize(value).replace(/(.)\/$/, "$1");
  if (state === null) return null;
  if (state.startsWith("/")) return path.posix.resolve(state, value);
  return normalizeRelative(path.posix.join(state, value));
}

const CD_COMMANDS = new Set(["cd", "pushd"]);
// Words in front of a command that do not change which command runs.
const PREFIX_WORDS = new Set(["{", "}", "!", "if", "then", "else", "elif", "fi", "do", "done", "while", "until", "time"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface Walk {
  /** The folder at the first command that names `readPath`, if any did. */
  atRead: Folder | undefined;
  /** The folder at the first command that is not a cd. */
  atFirstCommand: Folder | undefined;
  /** The folder the command ends in. */
  final: Folder;
}

function samePath(word: Word, readPath: string): boolean {
  if (word.dynamic) return false;
  return word.text === readPath || path.posix.normalize(word.text) === path.posix.normalize(readPath);
}

function walk(command: string, readPath: string | null, home: string | null): Walk {
  let state: Folder = "";
  const stack: Folder[] = [];
  let atRead: Folder | undefined;
  let atFirstCommand: Folder | undefined;
  for (const item of simpleCommands(tokenizeShell(command))) {
    if (item.type === "open") {
      stack.push(state);
      continue;
    }
    if (item.type === "close") {
      if (stack.length > 0) state = stack.pop()!;
      continue;
    }
    let start = 0;
    while (
      start < item.words.length &&
      (PREFIX_WORDS.has(item.words[start]!.text) || ASSIGNMENT.test(item.words[start]!.text))
    ) {
      start += 1;
    }
    if (start === item.words.length) continue;
    const name = item.words[start]!.text;
    const args = item.words.slice(start + 1);
    if (CD_COMMANDS.has(name) || name === "popd") {
      // A cd inside a pipeline or in the background runs in a subshell.
      const subshell =
        (item.before !== null && PIPES.has(item.before)) ||
        (item.after !== null && (PIPES.has(item.after) || item.after === "&"));
      if (!subshell) state = name === "popd" ? null : cdTarget(args, state, home);
      continue;
    }
    if (atFirstCommand === undefined) atFirstCommand = state;
    if (atRead === undefined && readPath !== null && args.some((word) => samePath(word, readPath))) {
      atRead = state;
    }
  }
  while (stack.length > 0) state = stack.pop()!;
  return { atRead, atFirstCommand, final: state };
}

/**
 * The folder the command was in when it read `readPath`: "" for the folder it
 * started in, a path relative to that, an absolute path, or null when a cd
 * went somewhere unknown ($VAR, cd -).
 */
export function folderForRead(command: string, readPath: string, home: string | null): Folder {
  const result = walk(command, readPath, home);
  if (result.atRead !== undefined) return result.atRead;
  if (result.atFirstCommand !== undefined) return result.atFirstCommand;
  return result.final;
}

/** The folder a command ends in, in the same form as folderForRead. */
export function folderAfter(command: string, home: string | null): Folder {
  return walk(command, null, home).final;
}
