import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const repositoryUrl =
  /https:\/\/github\.com\/vAPI-Network\/vapi-network\/(?:blob|tree)\/main\/([^\s)"'<>`\]]*)/g;
const headingCache = new Map();

try {
  const files = trackedFiles(["*.md"]);
  const workflowFiles = trackedFiles([".github/*.yml", ".github/**/*.yml"]);
  const problems = [];

  for (const file of files) {
    const lines = maskCode(readFileSync(join(repositoryRoot, file), "utf8").split(/\r?\n/));
    lines.forEach((line, index) => {
      for (const target of linkTargets(line)) {
        const problem = checkTarget(file, target);
        if (problem) problems.push(`${file}:${index + 1}: ${problem}`);
      }
      for (const url of line.matchAll(repositoryUrl)) {
        const problem = checkRepositoryUrl(url[1]);
        if (problem) problems.push(`${file}:${index + 1}: ${problem}`);
      }
    });
  }

  for (const file of workflowFiles) {
    readFileSync(join(repositoryRoot, file), "utf8")
      .split(/\r?\n/)
      .forEach((line, index) => {
        for (const url of line.matchAll(repositoryUrl)) {
          const problem = checkRepositoryUrl(url[1]);
          if (problem) problems.push(`${file}:${index + 1}: ${problem}`);
        }
      });
  }

  if (problems.length === 0) {
    console.log(`Link check passed: ${files.length} markdown files.`);
  } else {
    for (const problem of problems) console.log(problem);
    console.log(`Total: ${problems.length} broken links.`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Link check failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}

function trackedFiles(patterns) {
  const output = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...patterns],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  return [...new Set(output.split("\n").filter(Boolean))]
    .filter((file) => existsSync(join(repositoryRoot, file)))
    .sort();
}

function linkTargets(line) {
  const targets = [];
  for (const match of line.matchAll(/!?\[[^\]]*\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
    targets.push(match[1]);
  }
  const definition = line.match(/^\s{0,3}\[[^\]]+\]:\s+<?([^\s>]+)>?/);
  if (definition) targets.push(definition[1]);
  return targets;
}

function checkTarget(file, target) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return undefined;
  const hashIndex = target.indexOf("#");
  const pathPart = hashIndex === -1 ? target : target.slice(0, hashIndex);
  const anchor = hashIndex === -1 ? undefined : target.slice(hashIndex + 1);
  const decodedPath = safeDecode(pathPart.split("?")[0]);
  const resolved =
    decodedPath === ""
      ? join(repositoryRoot, file)
      : decodedPath.startsWith("/")
        ? join(repositoryRoot, decodedPath)
        : resolve(repositoryRoot, dirname(file), decodedPath);
  const display = relative(repositoryRoot, resolved) || ".";

  if (relative(repositoryRoot, resolved).startsWith("..")) {
    return `link leaves the repository: ${target}`;
  }
  if (!existsSync(resolved)) return `missing file ${display} (${target})`;
  if (anchor !== undefined && anchor !== "") {
    return checkAnchor(resolved, safeDecode(anchor), target);
  }
  return undefined;
}

function checkRepositoryUrl(rest) {
  const hashIndex = rest.indexOf("#");
  const pathPart = (hashIndex === -1 ? rest : rest.slice(0, hashIndex)).split("?")[0];
  const anchor = hashIndex === -1 ? undefined : rest.slice(hashIndex + 1);
  const cleanPath = safeDecode(pathPart).replace(/[.,;:]+$/, "");
  const resolved = join(repositoryRoot, cleanPath);
  const url = `.../main/${rest}`;
  if (relative(repositoryRoot, resolved).startsWith("..")) {
    return `link leaves the repository: ${url}`;
  }
  if (!existsSync(resolved)) return `missing file ${cleanPath || "."} (${url})`;
  if (anchor !== undefined && anchor !== "") {
    return checkAnchor(resolved, safeDecode(anchor), url);
  }
  return undefined;
}

function checkAnchor(path, anchor, target) {
  if (statSync(path).isDirectory()) {
    const readme = join(path, "README.md");
    if (!existsSync(readme)) return undefined;
    path = readme;
  }
  if (extname(path).toLowerCase() !== ".md") return undefined;
  const anchors = headingAnchors(path);
  if (anchors.has(anchor)) return undefined;
  return `missing anchor #${anchor} in ${relative(repositoryRoot, path)} (${target})`;
}

function headingAnchors(path) {
  const cached = headingCache.get(path);
  if (cached) return cached;
  const counts = new Map();
  const anchors = new Set();
  const source = readFileSync(path, "utf8").split(/\r?\n/);
  let fence = null;

  for (const line of source) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence !== null) {
      if (fenceMatch?.[1][0] === fence) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1][0];
      continue;
    }
    for (const html of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) anchors.add(html[1]);
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/);
    if (!heading) continue;
    const base = slug(heading[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }

  headingCache.set(path, anchors);
  return anchors;
}

function slug(text) {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

function maskCode(lines) {
  let fence = null;
  return lines.map((line) => {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence !== null) {
      if (fenceMatch?.[1][0] === fence) fence = null;
      return "";
    }
    if (fenceMatch) {
      fence = fenceMatch[1][0];
      return "";
    }
    return line.replace(/(`+)(?:(?!\1).)+?\1/g, (span) => " ".repeat(span.length));
  });
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
