import YAML from "yaml";

export interface Note<T = Record<string, unknown>> {
  data: T;
  body: string;
}

// The block may be empty, and its closing "---" must be a line of its own (a "---more" line is content).
const FM = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function parseNote<T = Record<string, unknown>>(text: string): Note<T> {
  // Some Windows editors save a byte order mark first, and reading as utf8 keeps it. Without
  // this the frontmatter would not match and its settings would be ignored without a word.
  // Notes are written back without it, which every editor reads the same.
  text = text.replace(/^\uFEFF/, "");
  const m = FM.exec(text);
  if (!m) return { data: {} as T, body: text };
  const data = (YAML.parse(m[1] ?? "") ?? {}) as T;
  return { data, body: text.slice(m[0].length) };
}

export function formatNote(data: Record<string, unknown>, body: string): string {
  const yaml = YAML.stringify(data).trimEnd();
  return `---\n${yaml}\n---\n\n${body.replace(/^\n+/, "")}`;
}
