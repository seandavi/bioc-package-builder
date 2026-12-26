// Parsers for what the scheduler reads: the commit feeds, the software manifest, config.yaml,
// and a git repository's ref advertisement. Pure functions; everything they return is validated.

const PACKAGE = /^[A-Za-z][A-Za-z0-9.]*$/;
const SHA = /^[0-9a-f]{40}$/;

export const isPackageName = (s: unknown): s is string => typeof s === "string" && s.length <= 100 && PACKAGE.test(s);

export interface FeedItem {
  package: string;
  sha: string;
  /** Commit date, not push date: ms since the epoch, or null if unreadable. */
  committedAt: number | null;
  /** First line of the commit message. Untrusted text. */
  subject: string;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) => {
    if (name) return ENTITIES[name] ?? all;
    const code = dec ? Number(dec) : parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** gitlog.xml items in feed order (newest commit date first). Malformed items are dropped. */
export function parseFeed(xml: string): FeedItem[] {
  if (!xml.includes("<rss")) throw new Error("not an RSS feed");
  const items: FeedItem[] = [];
  for (const [, body] of xml.matchAll(/<item>(.*?)<\/item>/gs)) {
    const field = (name: string) => body!.match(new RegExp(`<${name}>(.*?)</${name}>`, "s"))?.[1]?.trim() ?? "";
    const pkg = field("title");
    const sha = field("guid");
    if (!isPackageName(pkg) || !SHA.test(sha)) continue;
    // "2026-12-21 15:50:14 -0600" -> "2026-12-21T15:50:14-06:00"
    const date = Date.parse(field("pubDate").replace(/^(\S+) (\S+) ([+-]\d\d)(\d\d)$/, "$1T$2$3:$4"));
    const subject = decodeEntities(field("description")).trim().split("\n", 1)[0]!.slice(0, 160);
    items.push({ package: pkg, sha, committedAt: Number.isNaN(date) ? null : date, subject });
  }
  return items;
}

/** Package names in a Bioconductor software.txt. */
export function parseManifest(text: string): string[] {
  const names = [...text.matchAll(/^Package:[ \t]*(\S+)[ \t]*$/gm)].map((m) => m[1]!).filter(isPackageName);
  return [...new Set(names)];
}

/** What a dependency's new version probably broke: package -> when that was last said, and of which dependencies. */
export type Predictions = Record<string, { at: number; why: string }>;

/** rebuilds/<version>.json on the branch "evidence". Malformed entries are dropped. */
export function parsePredictions(json: string): Predictions {
  const builds = JSON.parse(json)?.builds;
  if (!Array.isArray(builds)) throw new Error("the list of predictions has no builds");
  const found = new Map<string, { at: number; why: string }>();
  for (const b of builds) {
    const at = typeof b?.at === "string" ? Date.parse(b.at) : NaN;
    const { package: by, version } = b?.because ?? {};
    if (!isPackageName(b?.package) || Number.isNaN(at) || !isPackageName(by) || typeof version !== "string") continue;
    const known = found.get(b.package);
    const why = `${by} ${version.slice(0, 50)}`;
    found.set(b.package, { at: Math.max(at, known?.at ?? 0), why: (known ? `${known.why}, ${why}` : why).slice(0, 200) });
  }
  return Object.fromEntries(found);
}

/** Release and devel versions from bioconductor.org/config.yaml. */
export function parseVersions(yaml: string): { release: string; devel: string } | null {
  const read = (key: string) => yaml.match(new RegExp(`^${key}:\\s*"?(\\d+\\.\\d+)"?\\s*$`, "m"))?.[1];
  const release = read("release_version");
  const devel = read("devel_version");
  return release && devel ? { release, devel } : null;
}

/** The git server answered, and said it has no such repository. */
export class NoSuchRepository extends Error {}

/**
 * Branch heads from GET <repo>/info/refs?service=git-upload-pack (protocol v0 pkt-lines).
 * git.bioconductor.org ignores Git-Protocol: version=2, so there is no ref-prefix to ask with and
 * every branch comes back (about 1.6 KB per package). Anything but a complete advertisement throws:
 * a missing branch must mean that the package has no such branch.
 */
export function parseBranchHeads(body: ArrayBuffer | Uint8Array): Map<string, string> {
  // latin1: one character per byte, because pkt-line lengths count bytes.
  const text = new TextDecoder("latin1").decode(body);
  const lines: (string | null)[] = []; // null: a flush
  for (let at = 0; at < text.length; ) {
    const hex = text.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error("malformed pkt-line");
    const length = parseInt(hex, 16);
    if (length !== 0 && (length < 4 || at + length > text.length)) throw new Error("truncated ref advertisement");
    lines.push(length ? text.slice(at + 4, at + length) : null);
    at += length || 4;
  }
  if (lines[0]?.trimEnd() !== "# service=git-upload-pack" || lines[1] !== null) throw new Error("not a ref advertisement");
  const first = lines[2];
  if (first?.startsWith("ERR ")) {
    // What gitolite says about a name it does not know. Any other error is the server's trouble.
    if (/ DENIED by fallthru/.test(first)) throw new NoSuchRepository(first.slice(4, 200).trim());
    throw new Error(`the git server reported: ${first.slice(4, 150).trim()}`);
  }
  if (lines.length < 4 || lines.indexOf(null, 2) !== lines.length - 1) throw new Error("truncated ref advertisement");
  // The first ref carries the capabilities; an empty repository has only those.
  if (!first?.includes("\0")) throw new Error("not a ref advertisement");
  const heads = new Map<string, string>();
  for (const line of lines.slice(2, -1)) {
    const ref = line!.match(/^([0-9a-f]{40}) ([^\0\n]+)/);
    if (!ref) throw new Error("malformed ref");
    if (ref[2]!.startsWith("refs/heads/")) heads.set(ref[2]!.slice("refs/heads/".length), ref[1]!);
  }
  return heads;
}
