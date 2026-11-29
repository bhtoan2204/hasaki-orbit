/**
 * The model cites what it read as `[tool #4]` or `[tool #6, #7]`: the number is the call's position in the turn, which
 * tells a reader nothing. In the transcript each number is shown with the tool that ran and what it was pointed at
 * (`#4 code.read_file · app/merchants/tiktok/tiktok.go`). A number with no matching call is left as written.
 */
export interface CitedCall {
  seq: number;
  tool: string;
  arguments?: unknown;
}

const TARGET_KEYS = ["path", "file", "query", "pattern", "symbol", "url", "repo", "key", "name"];

/** The one argument that says what the call looked at, shortened. */
export function callTarget(args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  for (const key of TARGET_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      const text = value.trim().replace(/\s+/g, " ");
      const line = typeof record.line === "number" ? `:${record.line}` : "";
      const shown = text.length > 60 ? `…${text.slice(-58)}` : text;
      return shown.replaceAll("`", "'") + line;
    }
  }
  return "";
}

export function expandToolCitations(text: string, calls: readonly CitedCall[] | undefined): string {
  if (!calls?.length || !text.includes("[tool ")) return text;
  const bySeq = new Map(calls.map((call) => [call.seq, call]));
  return text.replace(/\[tool ((?:#\d+(?:\s*,\s*)?)+)\]/g, (whole: string, list: string) => {
    const cited = [...list.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
    if (!cited.every((seq) => bySeq.has(seq))) return whole;
    return cited
      .map((seq) => {
        const call = bySeq.get(seq)!;
        const target = callTarget(call.arguments);
        return `\`#${seq} ${call.tool}${target ? ` · ${target}` : ""}\``;
      })
      .join(" ");
  });
}
