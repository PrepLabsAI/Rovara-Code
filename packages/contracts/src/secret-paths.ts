// Which paths hold secrets by their NAME (a `.env`, a key, a credentials file, a folder called `secrets`). One definition for every reader that must not open such a file: the answer service's code reads
// (core/answers/secret-files.ts), the wiki builder's file tools (worker) and the wiki's citation check. A name is judged on its own: nothing here reads a file. Browser-safe: no Node import.

const SECRET_DIRS = /^(?:\.?secrets?|\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.git|\.?credentials?|\.env|private[-_]?keys?|keys|certs?|certificates)$/iu;
const SECRET_FILE = new RegExp([
  String.raw`^\.env(?:\..*)?$`, String.raw`^.*\.env$`,
  String.raw`^.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|p8|ppk|tfstate|tfvars|gpg|asc)$`,
  String.raw`^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?$`,
  String.raw`^\.(?:npmrc|netrc|pypirc|htpasswd|git-credentials|dockercfg|pgpass|envrc|vault-token)$`, String.raw`^.*\.tfstate(?:\..*)?$`, String.raw`^.*\.keytab$`,
  String.raw`^credentials?(?:\..*)?$`, String.raw`^kubeconfig(?:\..*)?$`,
  String.raw`^service[-_]?account.*\.json$`,
].join("|"), "iu");
// "secretary" is not a secret: a name is secret-shaped when "secret" stands as a word of its own (start, end or beside a separator).
const SECRET_WORD = /(?:^|[^a-z])secrets?(?:[^a-z]|$)/iu;

/** Whether a path, given as its folder and file names from the repository root, names a secret: its file name, or any folder of it, is secret-shaped. Empty segments are skipped. */
export function secretShapedSegments(segments: readonly string[]): boolean {
  const named = segments.filter((segment) => segment !== "");
  const name = named[named.length - 1];
  if (name === undefined) return false;
  for (const folder of named.slice(0, -1)) if (SECRET_DIRS.test(folder) || SECRET_WORD.test(folder) || SECRET_FILE.test(folder)) return true;
  return SECRET_FILE.test(name) || SECRET_WORD.test(name) || SECRET_DIRS.test(name);
}

/** The same for a `/`-separated path (a backslash is a separator too, so `a\.env` is refused as `a/.env` is). */
export const secretShapedName = (path: string): boolean => secretShapedSegments(path.split(/[\\/]/u));

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/u;
/** Whether a file's text holds a private key block (a file with a harmless name that is a key is still refused). */
export const holdsPrivateKeyBlock = (text: string): boolean => PRIVATE_KEY_BLOCK.test(text);
