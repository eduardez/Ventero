#!/usr/bin/env bun
// File: scripts/release-prepare.mjs
// Purpose: Derive next SemVer from Conventional Commits, bump versions,
//          write CHANGELOG.md section, commit + create annotated tag
//          (--dry-run / --no-commit / --tag-only). --notes prints a section.
// Backlinks: .github/workflows/release.yml, CHANGELOG.md, docs/releases.md

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const LEVELS = ['major', 'minor', 'patch'];
const TYPES = {
  feat: 'Features',
  fix: 'Bug Fixes',
  perf: 'Performance',
  refactor: 'Refactor',
  docs: 'Documentation',
  chore: 'Chores',
  ci: 'CI',
  build: 'Build',
  test: 'Tests',
  style: 'Style',
  revert: 'Reverts',
};

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' });
}

function parseArgs(argv) {
  const opts = { dryRun: false, level: null, since: null, noCommit: false, notes: null, tagOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--no-commit') opts.noCommit = true;
    else if (arg === '--tag-only') opts.tagOnly = true;
    else if (arg === '--level') opts.level = argv[++i];
    else if (arg === '--since') opts.since = argv[++i];
    else if (arg === '--notes') opts.notes = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: bun scripts/release-prepare.mjs [--dry-run] [--level major|minor|patch] [--since <rev>] [--no-commit] | --tag-only | --notes <version>');
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (opts.level && !LEVELS.includes(opts.level)) {
    throw new Error(`--level must be one of ${LEVELS.join(', ')}`);
  }
  return opts;
}

function lastTag() {
  const out = git(['tag', '--list', 'v*', '--sort=-v:refname']).trim();
  return out ? out.split('\n')[0] : null;
}

function commitsSince(since) {
  const range = since ? `${since}..HEAD` : 'HEAD';
  const raw = git(['log', '--format=%B%x1e', range]);
  return raw
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map(parseCommit);
}

export function parseCommit(message) {
  const [headerLine, ...rest] = message.split('\n');
  const body = rest.join('\n').trim();
  const match = /^([a-zA-Z]+)(?:\(([^)]*)\))?(!)?: (.+)$/.exec(headerLine.trim());
  if (!match) return { conventional: false, header: headerLine.trim() };
  const [, type, scope, bang, subject] = match;
  const breaking = Boolean(bang) || /(^|\n)BREAKING[ -]CHANGE:/.test(body);
  return { conventional: true, type: type.toLowerCase(), scope: scope ?? null, subject: subject.trim(), breaking };
}

export function renderSection(version, commits, date) {
  const breaking = commits.filter((c) => c.breaking);
  const groups = new Map();
  for (const c of commits) {
    if (!c.conventional || c.breaking) continue; // breaking listed separately
    if (!groups.has(c.type)) groups.set(c.type, []);
    groups.get(c.type).push(c);
  }
  const lines = [`## [${version}] - ${date}`, ''];
  if (breaking.length) {
    lines.push('### BREAKING CHANGES', '');
    for (const c of breaking) lines.push(`- ${c.scope ? `${c.scope}: ` : ''}${c.subject}`);
    lines.push('');
  }
  const order = Object.keys(TYPES);
  const types = [...groups.keys()].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib);
  });
  for (const type of types) {
    lines.push(`### ${TYPES[type] ?? type}`, '');
    for (const c of groups.get(type)) lines.push(`- ${c.scope ? `${c.scope}: ` : ''}${c.subject}`);
    lines.push('');
  }
  if (breaking.length === 0 && groups.size === 0) {
    lines.push('### Changes', '', '- No conventional commits since the previous tag.', '');
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function resolveLevel(commits, currentVersion, requested) {
  if (requested) return { level: requested, reason: 'explicit --level' };
  const conventional = commits.filter((c) => c.conventional);
  const breaking = conventional.some((c) => c.breaking);
  const feature = conventional.some((c) => c.type === 'feat');
  const major = Number(currentVersion.split('.')[0]);
  // Conventional Commits: while 0.x, breaking changes bump minor instead of
  // major so pre-1.0 consumers are not silently promised API stability.
  if (breaking) {
    return { level: major === 0 ? 'minor' : 'major', reason: major === 0 ? 'breaking change (0.x -> minor)' : 'breaking change' };
  }
  if (feature) return { level: 'minor', reason: 'feat commit' };
  return { level: 'patch', reason: 'fix/chore/other conventional commits' };
}

export function bumpVersion(version, level) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (![major, minor, patch].every(Number.isInteger)) throw new Error(`invalid current version: ${version}`);
  if (level === 'major') return `${major + 1}.0.0`;
  if (level === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function replaceLine(text, pattern, replacement, file) {
  if (!pattern.test(text)) throw new Error(`${file}: pattern not found: ${pattern}`);
  return text.replace(pattern, replacement);
}

function updatePackageJson(text, version) {
  return replaceLine(text, /("version":\s*")[^"]+(")/, `$1${version}$2`, 'package.json');
}

function updateChart(text, version) {
  let out = replaceLine(text, /(^version:\s*).+$/m, `$1${version}`, 'Chart.yaml');
  out = replaceLine(out, /(^appVersion:\s*).+$/m, `$1"${version}"`, 'Chart.yaml');
  return out;
}

function updateChangelog(text, section) {
  const marker = '## [Unreleased]';
  const idx = text.indexOf(marker);
  if (idx === -1) throw new Error('CHANGELOG.md: missing "## [Unreleased]" section');
  // Insert the generated section directly after the Unreleased block, leaving
  // manual Unreleased notes untouched (owner prunes them by hand).
  const afterMarker = idx + marker.length;
  const next = /^## \[/m.exec(text.slice(afterMarker));
  const insertAt = next ? afterMarker + next.index : text.length;
  const head = text.slice(0, insertAt).trimEnd();
  const tail = text.slice(insertAt);
  return `${head}\n\n${section}${tail ? `\n${tail}` : ''}`.trimEnd() + '\n';
}

// Minimal unified-style diff: common prefix/suffix trim, changed middle printed.
function lineDiff(oldText, newText, file) {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out = [`--- a/${file}`, `+++ b/${file}`, `@@ -${start + 1},${endA - start} +${start + 1},${endB - start} @@`];
  for (const line of a.slice(start, endA)) out.push(`-${line}`);
  for (const line of b.slice(start, endB)) out.push(`+${line}`);
  return out.join('\n');
}

function notesFor(version) {
  const text = readFileSync('CHANGELOG.md', 'utf8');
  // Prerelease tags (e.g. v0.2.0-rc.1) reuse the section of their base version.
  const candidates = [version, version.split('-')[0]];
  for (const candidate of [...new Set(candidates)]) {
    const header = `## [${candidate}]`;
    const idx = text.indexOf(header);
    if (idx === -1) continue;
    const rest = text.slice(idx + header.length);
    const next = /^## \[/m.exec(rest);
    return text.slice(idx, next ? idx + header.length + next.index : text.length).trim() + '\n';
  }
  throw new Error(`CHANGELOG.md: no section for ${version}; run release-prepare first`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.notes) {
    process.stdout.write(notesFor(opts.notes));
    return;
  }

  const pkgText = readFileSync('package.json', 'utf8');
  if (opts.tagOnly) {
    const version = JSON.parse(pkgText).version;
    const tag = `v${version}`;
    const section = notesFor(version); // fail early if CHANGELOG lacks the section
    if (!section.trim()) throw new Error(`CHANGELOG.md section empty for ${tag}`);
    if (git(['status', '--porcelain']).trim()) throw new Error('working tree not clean; commit before tagging');
    if (git(['tag', '--list', tag]).trim()) throw new Error(`tag ${tag} already exists`);
    git(['tag', '-a', tag, '-m', `release ${tag}`]);
    console.log(`created annotated tag ${tag} (push with: git push origin ${tag})`);
    return;
  }

  const current = JSON.parse(pkgText).version;
  const since = opts.since ?? lastTag();
  const commits = commitsSince(since);
  const conventional = commits.filter((c) => c.conventional);
  if (!opts.level && conventional.length === 0) {
    throw new Error('no conventional commits since last tag; pass --level explicitly');
  }
  const { level, reason } = resolveLevel(commits, current, opts.level);
  const next = bumpVersion(current, level);
  const date = new Date().toISOString().slice(0, 10);
  const section = renderSection(next, conventional, date);

  const chartPath = 'deploy/helm/cervantes-compute/Chart.yaml';
  const changes = [
    ['package.json', pkgText, updatePackageJson(pkgText, next)],
    [chartPath, readFileSync(chartPath, 'utf8'), updateChart(readFileSync(chartPath, 'utf8'), next)],
    ['CHANGELOG.md', readFileSync('CHANGELOG.md', 'utf8'), updateChangelog(readFileSync('CHANGELOG.md', 'utf8'), section)],
  ];

  console.log(`release: ${current} -> ${next} (${level}: ${reason})`);
  console.log(`commits since ${since ?? 'root'}: ${commits.length} (${conventional.length} conventional)`);
  if (opts.dryRun) {
    for (const [file, before, after] of changes) console.log(`\n${lineDiff(before, after, file)}`);
    console.log('\n--dry-run: no files written, no tag created');
    return;
  }

  const tag = `v${next}`;
  if (git(['tag', '--list', tag]).trim()) throw new Error(`tag ${tag} already exists`);
  const dirty = git(['status', '--porcelain', '--', ...changes.map(([file]) => file)]).trim();
  if (dirty) throw new Error(`release files have uncommitted changes; commit or stash first:\n${dirty}`);
  for (const [file, , after] of changes) writeFileSync(file, after);
  if (opts.noCommit) {
    console.log('--no-commit: wrote files only; commit and tag after review');
    return;
  }
  git(['add', ...changes.map(([file]) => file)]);
  git(['commit', '-m', `chore(release): ${tag}`]);
  git(['tag', '-a', tag, '-m', `release ${tag}`]);
  console.log(`committed chore(release): ${tag} and created annotated tag (push with: git push origin HEAD ${tag})`);
}

if (import.meta.main) {
  main();
}
