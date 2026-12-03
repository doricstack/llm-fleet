export const ENTRIES = {
  collector: "bin/secret_values.py",
} as const;

const DRIVE_ROOT = /^[A-Za-z]:[/\\]/;
const POSIX_ROOT = /^\/(?!\/).+/;

export function entryArgv(root: string, action: "--settings" | "--collect",
                          configured?: string, named: readonly string[] = []): string[] | null {
  // The engine supplies its install path. An environment variable cannot change
  // how the operating system interprets an absolute path.
  const windows = DRIVE_ROOT.test(root) || root.startsWith("\\\\");
  if (!windows && !POSIX_ROOT.test(root)) return null;
  const python = configured || (windows ? "" : "/usr/bin/python3");
  const absolute = windows ? /^[A-Za-z]:[/\\].+\.exe$/i : POSIX_ROOT;
  if (!absolute.test(python) || /[\x00-\x1f]/.test(python)) return null;
  return [python, "-I", "-B", `${root}/${ENTRIES.collector}`, action, ...named.flatMap(path => ["--also", path])];
}
