#!/usr/bin/env node
// Catalogue the upstream Rocketbox avatars and animations without downloading
// any asset: one recursive git tree listing at the pinned commit (falling back
// to per-folder trees if GitHub truncates it), plus the blob text of any Git
// LFS pointer to read the real size and content hash. Needs only Node 22.12+
// and an authenticated `gh` CLI.
//
// Every downloaded file gets a content hash for pipeline/download.mjs and
// pipeline/download-anims.mjs to check: `sha`, the git blob sha1 from the tree listing, or, for a file
// stored in Git LFS, `lfsOid`, the sha256 of the real content.
//
//   node pipeline/catalog.mjs
//
// Writes pipeline/avatars.json and pipeline/animations.json.

import { execFile } from 'node:child_process';
import { readFile, writeFile, rename, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

const CONCURRENCY = 6;
const LFS_POINTER_MAX = 1024; // pointer files are ~130 bytes
const ASSET_EXT = /\.(fbx|tga|png|max|jpg|jpeg)$/i;

// Every API call goes through one limiter, so nested walks never multiply the
// concurrency. A finished call hands its slot straight to the next waiter
// (`active` stays counted), so no new call can slip in between and more than
// CONCURRENCY calls never run at once.
let active = 0;
const waiting = [];
async function limited(fn) {
  if (active < CONCURRENCY) active++;
  else await new Promise((resolve) => waiting.push(resolve));
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

const gh = (path) => limited(() => ghCall(path));

async function ghCall(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await run('gh', ['api', '-H', 'Accept: application/vnd.github+json', path], {
        maxBuffer: 64 * 1024 * 1024,
      });
      return JSON.parse(stdout);
    } catch (err) {
      const text = String(err.stderr ?? err.message);
      const limited = /rate limit|HTTP 403|HTTP 429|secondary/i.test(text);
      if (attempt >= 4 || !limited) throw new Error(`gh api ${path}: ${text.trim()}`, { cause: err });
      await waitForRateLimit(attempt);
    }
  }
}

async function waitForRateLimit(attempt) {
  let wait = 2 ** attempt * 5_000;
  try {
    const { stdout } = await run('gh', ['api', 'rate_limit']);
    const core = JSON.parse(stdout).resources.core;
    if (core.remaining === 0) wait = Math.max(wait, core.reset * 1000 - Date.now() + 1000);
  } catch {
    // fall back to the exponential wait
  }
  console.warn(`rate limited, waiting ${Math.round(wait / 1000)} s`);
  await new Promise((resolve) => setTimeout(resolve, wait));
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// Every blob under Assets/, as { path, size, sha }.
async function listAssets(repo, commit) {
  const root = await gh(`repos/${repo}/git/trees/${commit}?recursive=1`);
  if (!root.truncated) return root.tree.filter((e) => e.type === 'blob' && e.path.startsWith('Assets/'));
  // Truncated: walk the tree one folder at a time instead.
  const blobs = [];
  const walk = async (sha, prefix) => {
    const tree = await gh(`repos/${repo}/git/trees/${sha}`);
    const dirs = [];
    for (const e of tree.tree) {
      const path = prefix ? `${prefix}/${e.path}` : e.path;
      if (e.type === 'blob') blobs.push({ ...e, path });
      else if (e.type === 'tree') dirs.push([e.sha, path]);
    }
    await Promise.all(dirs.map(([s, p]) => walk(s, p)));
  };
  const assets = (await gh(`repos/${repo}/git/trees/${commit}`)).tree.find((e) => e.path === 'Assets');
  await walk(assets.sha, 'Assets');
  return blobs;
}

// Replace the size of LFS pointers with the size they point at, and keep the
// content's sha256 (the pointer's oid).
async function resolveLfs(blobs, repo) {
  const suspects = blobs.filter((b) => ASSET_EXT.test(b.path) && b.size < LFS_POINTER_MAX);
  await mapLimit(suspects, CONCURRENCY, async (b) => {
    const blob = await gh(`repos/${repo}/git/blobs/${b.sha}`);
    const text = Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8');
    const m = /^version https:\/\/git-lfs\S*\n(?:[\s\S]*\n)?size (\d+)/m.exec(text);
    const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(text);
    if (m && oid) {
      b.lfs = true;
      b.size = Number(m[1]);
      b.lfsOid = oid[1];
    }
  });
  return suspects.filter((b) => b.lfs).length;
}

// Uncompressed TGA = 18-byte header + 26-byte footer + w*h*bpp. Infer the
// dimensions from the size (power-of-two sides, aspect ratio at most 2:1).
export function tgaDimensions(size) {
  const pixels = size - 44;
  for (const bpp of [4, 3]) {
    if (pixels % bpp) continue;
    const n = pixels / bpp;
    for (let w = 8192; w >= 64; w /= 2) {
      const h = n / w;
      if (Number.isInteger(h) && (h & (h - 1)) === 0 && h <= w && w / h <= 2) {
        return { width: w, height: h, channels: bpp };
      }
    }
  }
  return null;
}

// The content hash download.mjs checks: the LFS oid, else the git blob sha.
const hashOf = (b) => (b.lfsOid ? { lfsOid: b.lfsOid } : { sha: b.sha });
const fileRef = (b) => ({ path: b.rel, size: b.size, ...hashOf(b) });

export function textureInfo(file, size, hash) {
  const name = file.replace(/\.tga$/i, '');
  const map = /opacity/i.test(name) && /color/i.test(name)
    ? 'opacity'
    : /wrinkle|- wr/i.test(name)
      ? 'wrinkle-normal'
      : /normal/i.test(name)
        ? 'normal'
        : /specular/i.test(name)
          ? 'specular'
          : /color/i.test(name)
            ? 'color'
            : 'other';
  // f001_head_normal_wrinkle -> head, sm002_body_color_acu -> body,
  // f001_opacity_color -> opacity (hair, lashes), m003_glasses_opacity_color -> glasses.
  const tokens = name.replace(/^[a-z]+\d+_?/i, '').replace(/ - wr$/i, '').split('_').filter(Boolean);
  while (tokens.length > 1 && /^(color|normal|specular|wrinkle|acu|blue|a)$/i.test(tokens.at(-1))) tokens.pop();
  if (tokens.length > 1 && /^opacity$/i.test(tokens.at(-1))) tokens.pop();
  const part = tokens.length && !/^(color|normal|specular)$/i.test(tokens[0]) ? tokens.join('_') : 'body';
  const info = { file, size, ...hash, map, part };
  const dims = /\.tga$/i.test(file) ? tgaDimensions(size) : null;
  if (dims) Object.assign(info, { inferred: dims });
  return info;
}

const file = (b) => b.path.split('/').pop();

export function animationCategory(id) {
  const n = id.replace(/^[fm]_/, '');
  if (/^sit_|^social loafing/.test(n)) return 'sit';
  if (/^(walk|run|turn|waiting_walk)/.test(n)) return 'locomotion';
  if (/^crouch/.test(n)) return 'crouch';
  if (/^dancing/.test(n)) return 'dance';
  if (/^(cell_phone|documents?|documentfile|drink|newspaper|headphones|hold_bag|trolley|umbrella|take_picture|work_)/.test(n))
    return 'interaction';
  if (/(knock|listen|try)_door|invite_sit/.test(n)) return 'interaction';
  if (/^idle/.test(n)) return 'idle';
  if (/^gestic_talk|^gestic_presentation|^moderate/.test(n)) return 'talk';
  if (/^gestic_listen/.test(n)) return 'listen';
  if (/^(gestic|cheer|claphands|wave|drunk_gestic)/.test(n)) return 'gesture';
  return 'other';
}

async function main() {
  const args = process.argv.slice(2);
  let check = false;
  for (const arg of args) {
    if (arg === '--check') {
      check = true;
    } else if (arg === '--help') {
      console.log('Usage: node pipeline/catalog.mjs [--check]');
      return;
    } else {
      console.error(`unknown argument ${arg}`);
      process.exit(1);
    }
  }

  const upstream = JSON.parse(await readFile(join(here, 'upstream.json'), 'utf8'));
  const { repository: repo, commit } = upstream;

  const blobs = await listAssets(repo, commit);
  const lfsCount = await resolveLfs(blobs, repo);

  // ---- avatars ---------------------------------------------------------------

  const folders = new Map();
  for (const b of blobs) {
    const parts = b.path.split('/');
    if (parts[1] !== 'Avatars' || parts.length < 5) continue;
    const key = `${parts[2]}/${parts[3]}`;
    if (!folders.has(key)) folders.set(key, []);
    folders.get(key).push({ ...b, rel: parts.slice(4).join('/') });
  }

  const avatars = [];
  const anomalies = [];
  for (const [key, entries] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
    const [category, name] = key.split('/');
    const body = entries.find((e) => e.rel === `Export/${name}.fbx`);
    const facial = entries.find((e) => e.rel === `Export/${name}_facial.fbx`);
    if (!body) {
      const other = [...folders.keys()].find((k) => k !== key && k.endsWith(`/${name}`));
      anomalies.push({
        folder: `Assets/Avatars/${key}`,
        files: entries.map((e) => ({ file: e.rel, size: e.size })),
        note: other
          ? `stray copy without a body FBX or textures; the complete avatar is Assets/Avatars/${other}`
          : 'no body FBX',
      });
      continue;
    }
    const gender = /(^|_)Female(_|$)/.test(name) ? 'female' : /(^|_)Male(_|$)/.test(name) ? 'male' : null;
    const prefix = name.split('_')[0];
    const profession = category === 'Professions' && !/^(Female|Male)$/.test(prefix) ? prefix : null;
    const textures = entries
      .filter((e) => e.rel.startsWith('Textures/') && /\.tga$/i.test(e.rel))
      .map((e) => textureInfo(file(e), e.size, hashOf(e)))
      .sort((a, b) => a.file.localeCompare(b.file));
    const extras = entries
      .filter((e) => e.rel.startsWith('Textures/') && !/\.tga$/i.test(e.rel))
      .map((e) => ({ file: file(e), size: e.size, ...hashOf(e) }));
    const thumb = entries.find((e) => !e.rel.includes('/') && /\.png$/i.test(e.rel));
    const textureBytes = textures.reduce((s, t) => s + t.size, 0);
    avatars.push({
      id: name,
      category: category.toLowerCase(),
      path: `Assets/Avatars/${key}`,
      gender,
      age: category === 'Children' ? 'child' : 'adult',
      profession,
      body: fileRef(body),
      facial: facial ? fileRef(facial) : null,
      thumbnail: thumb ? fileRef(thumb) : null,
      textures,
      ...(extras.length ? { otherTextureFiles: extras } : {}),
      totals: {
        fbx: body.size + (facial?.size ?? 0),
        textures: textureBytes,
        textureCount: textures.length,
      },
    });
  }

  // ---- animations --------------------------------------------------------------

  const VARIANT_NOTES = {
    static: 'motion extracted on all axes: the root stays at the origin (in place)',
    xy: 'horizontal (ground-plane) root motion kept; vertical motion extracted',
    xyz: 'full root motion kept, including height (sitting down, standing up, turning)',
  };

  const variantMap = new Map();
  for (const b of blobs) {
    const parts = b.path.split('/');
    if (parts[1] !== 'Animations' || parts.length !== 4) continue;
    if (!variantMap.has(parts[2])) variantMap.set(parts[2], []);
    variantMap.get(parts[2]).push(b);
  }
  const variants = [...variantMap]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, files]) => {
      const variant = folder.replace(/^.*_motextr_/, '');
      const list = files
        .filter((b) => /\.fbx$/i.test(b.path))
        .map((b) => {
          const id = file(b).replace(/(\.max)?\.fbx$/i, '');
          return {
            id,
            file: file(b),
            size: b.size,
            ...hashOf(b),
            skeleton: id.startsWith('f_') ? 'female' : id.startsWith('m_') ? 'male' : null,
            category: animationCategory(id),
          };
        })
        .sort((a, b) => a.id.localeCompare(b.id));
      return {
        variant,
        folder: `Assets/Animations/${folder}`,
        note: VARIANT_NOTES[variant] ?? null,
        count: list.length,
        totalSize: list.reduce((s, f) => s + f.size, 0),
        files: list,
      };
    });

  // ---- write -------------------------------------------------------------------

  const header = { repository: repo, commit, lfsPointersResolved: lfsCount };
  const avatarPath = join(here, 'avatars.json');
  const animPath = join(here, 'animations.json');
  const avatarsOutput = `${JSON.stringify({ ...header, count: avatars.length, avatars, anomalies }, null, 2)}\n`;
  const animsOutput = `${JSON.stringify({ ...header, variants }, null, 2)}\n`;

  if (check) {
    const currentAvatars = await readFile(avatarPath, 'utf8').catch(() => '');
    const currentAnims = await readFile(animPath, 'utf8').catch(() => '');
    if (avatarsOutput !== currentAvatars || animsOutput !== currentAnims) {
      console.error('Catalogues are out of date.');
      process.exit(1);
    }
    console.log('Catalogues are up to date.');
  } else {
    await writeFile(`${avatarPath}.tmp`, avatarsOutput);
    await writeFile(`${animPath}.tmp`, animsOutput);
    await rename(`${avatarPath}.tmp`, avatarPath);
    await rename(`${animPath}.tmp`, animPath);
  }

  const byCat = Object.groupBy(avatars, (a) => a.category);
  console.log(
    `avatars: ${avatars.length} (${Object.entries(byCat).map(([k, v]) => `${k} ${v.length}`).join(', ')}), ` +
      `anomalies: ${anomalies.length}, LFS pointers: ${lfsCount}`,
  );
  console.log(`animations: ${variants.map((v) => `${v.variant} ${v.count}`).join(', ')}`);
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === await realpath(process.argv[1]).catch(() => '');
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
