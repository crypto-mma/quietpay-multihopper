// Scans every file git would commit, plus commit messages, for things that must never be published.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const optional = (command, args) => {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return ""; // This machine does not have that setting, so there is nothing to look for.
  }
};
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Who is running this comes from the machine, so no name has to be written in the repo.
const listed = existsSync(join(root, ".private-terms")) ? readFileSync(join(root, ".private-terms"), "utf8").split("\n") : [];
const globalName = optional("git", ["config", "--global", "user.name"]);
const globalMail = optional("git", ["config", "--global", "user.email"]);
const fullName = process.platform === "darwin" ? optional("id", ["-F"]) : "";
const terms = [...new Set([userInfo().username, fullName, globalName, globalMail, ...listed].map((term) => term.trim()).filter((term) => term.length >= 4 && !["root", "runner"].includes(term)))];

const x = (length) => "a1B2".repeat(length / 4);
const RULES = [
  { name: "em or en dash", pattern: /[\u2013\u2014]|&[mn]dash;|&#x?(?:8211|8212|2013|2014);/gi, planted: `a ${String.fromCodePoint(0x2014)} b` },
  { name: "home folder path", pattern: /\/(?:Users|home)\/[A-Za-z]/g, planted: ["", "Users", "someone"].join("/") },
  { name: "private name or handle", pattern: new RegExp(`(?<![A-Za-z0-9])(?:${terms.map(escape).join("|")})(?![A-Za-z0-9])`, "gi"), planted: `by ${terms[0]}` },
  { name: "email address", pattern: /[\w.+-]+@(?!quietpay\.invalid|anthropic\.com)[\w-]+\.(?:com|net|org|io|kr|dev|xyz)\b/gi, planted: ["someone", "example.com"].join("@") },
  { name: "MultiHopper key or webhook secret", pattern: /\b(?:mh_(?:live|test)|whsec)_[A-Za-z0-9]{16,}/g, planted: `mh_live_${x(24)}` },
  { name: "cloud or git token", pattern: /\b(?:AKIA[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{24,}|AIza[\w-]{30,})/g, planted: `ghp_${x(36)}` },
  { name: "private key block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, planted: ["-----BEGIN", "PRIVATE KEY-----"].join(" ") },
  { name: "Solana secret key", pattern: /(?<![1-9A-HJ-NP-Za-km-z+/=])[1-9A-HJ-NP-Za-km-z]{87,88}(?![1-9A-HJ-NP-Za-km-z+/=])|\[(?:\s*\d{1,3}\s*,){63}\s*\d{1,3}\s*\]/g, planted: x(88) },
];

// A scanner that finds nothing proves nothing, so each rule must first catch a planted example.
for (const { name, pattern, planted } of RULES) assert.match(planted, new RegExp(pattern.source, pattern.flags.replace("g", "")), `rule "${name}" does not work`);

const files = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter((file) => file && existsSync(join(root, file)));
const sources = files.map((file) => [file, `${file}\n${readFileSync(join(root, file), "utf8")}`]);
const history = optional("git", ["-C", root, "log", "--format=%an <%ae>%n%cn <%ce>%n%B"]);
sources.push(["git history", history]);

const found = [];
for (const [file, text] of sources) {
  for (const { name, pattern } of RULES) {
    for (const match of text.matchAll(pattern)) {
      // Images and video can contain any bytes; only long text rules mean something there.
      if (/\.(png|mp4)$/.test(file) && name !== "home folder path") continue;
      found.push(`${file}:${text.slice(0, match.index).split("\n").length - 1 || 1}  ${name}`);
    }
  }
}
if (found.length > 0) {
  console.error([...new Set(found)].join("\n"));
  console.error(`hygiene: ${found.length} problems`);
  process.exit(1);
}
console.log(`hygiene: 0 problems in ${files.length} files and the git history (${RULES.length} rules, ${terms.length} private terms, each rule caught its planted example)`);
