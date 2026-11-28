// Just enough T-SQL reading to cut input into batches as `sqlcmd` does: `GO` on a line of its own, unless
// it is inside a string, a quoted name or a comment. No dependencies.

type State = { quote: "'" | '"' | "]" | null; comments: number };

/** Reads one line from `state`; returns the code on it (comments left out, strings kept). */
function scanLine(line: string, state: State): string {
  let code = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const pair = c + (line[i + 1] ?? "");
    if (state.comments) {
      // Block comments nest in T-SQL.
      if (pair === "*/") state.comments--;
      else if (pair === "/*") state.comments++;
      else continue;
      i++;
    } else if (state.quote) {
      code += c;
      if (c !== state.quote) continue;
      // A doubled quote is the character itself.
      if (line[i + 1] === c) code += line[++i];
      else state.quote = null;
    } else if (pair === "--") {
      break;
    } else if (pair === "/*") {
      state.comments++;
      code += " ";
      i++;
    } else {
      code += c;
      if (c === "'" || c === '"') state.quote = c;
      else if (c === "[") state.quote = "]";
    }
  }
  return code;
}

const outside = (s: State) => !s.quote && !s.comments;

const GO = /^\s*go\s*;?\s*$/i;

/** The batches of a script, split at the `GO` lines; empty ones are dropped. */
export function splitBatches(sql: string): string[] {
  const state: State = { quote: null, comments: 0 };
  const batches: string[] = [];
  let lines: string[] = [];
  let hasCode = false;
  const cut = () => {
    if (hasCode) batches.push(lines.join("\n").trim());
    lines = [];
    hasCode = false;
  };
  for (const line of sql.split(/\r?\n/)) {
    const wasOutside = outside(state);
    const code = scanLine(line, state);
    if (wasOutside && GO.test(code)) cut();
    else {
      lines.push(line);
      if (code.trim()) hasCode = true;
    }
  }
  // A comment or string left open goes to the server, which says what is wrong.
  if (!outside(state)) hasCode = true;
  cut();
  return batches;
}

/** Whether the last line of `sql` is a `GO` that ends the batch (not one inside a string or comment). */
export function endsWithGo(sql: string): boolean {
  const state: State = { quote: null, comments: 0 };
  const lines = sql.split(/\r?\n/);
  const last = lines.pop()!;
  for (const line of lines) scanLine(line, state);
  return outside(state) && GO.test(scanLine(last, state));
}

/** Statements whose `;` are inside them: only `GO` ends such a batch. */
const BLOCK_START = /^(declare\b|begin\b(?!\s+(distributed\s+)?tran)|if\b|while\b|(create(\s+or\s+alter)?|alter)\s+(proc|procedure|function|trigger)\b)/i;

/**
 * Whether the SQL typed so far in the shell runs now, without waiting for `GO`: it ends with `;` (outside
 * strings and comments) and isn't a block (DECLARE, BEGIN, IF, WHILE, CREATE PROCEDURE…).
 */
export function endsStatement(sql: string): boolean {
  const state: State = { quote: null, comments: 0 };
  const code = sql
    .split(/\r?\n/)
    .map((l) => scanLine(l, state))
    .join("\n")
    .trim();
  return outside(state) && code.endsWith(";") && !BLOCK_START.test(code.replace(/^[;\s]+/, ""));
}
