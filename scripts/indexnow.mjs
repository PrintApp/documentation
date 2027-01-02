// Submit the docs pages a release changed to IndexNow (Bing, Yandex, Seznam, Naver; not Google).
// Run by .github/workflows/indexnow.yml on every push to main:
//
//   1. wait until Mintlify has published the commit,
//   2. list the pages changed since the last successful run, so a failed run is made up for,
//   3. submit those that are live, in the sitemap and open to search engines.
//
// Only changed pages are sent: IndexNow is for change notices, not for resending a whole site.
//
//   DRY_RUN=true BASE=<commit> node scripts/indexnow.mjs     list the pages, submit nothing

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const DOCS = 'https://print.app/docs';
// Public by design: the website serves it at https://print.app/<key>.txt (public/ in
// print-app-website). If the key is changed there, change it here too.
const KEY = '55f38edfe42ad9d45226163d3d835fd6';
const KEY_URL = `https://print.app/${KEY}.txt`;

const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA, BASE, BEFORE } = process.env;
const dryRun = process.env.DRY_RUN === 'true';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
const get = (url, options = {}) => fetch(url, { signal: AbortSignal.timeout(30_000), ...options });

async function github(path) {
  const res = await get(`https://api.github.com/repos/${GITHUB_REPOSITORY}/${path}`, {
    headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub ${path}: HTTP ${res.status}`);
  return res.json();
}

async function waitForMintlify() {
  for (let i = 0; i < 60; i++) {
    const { check_runs } = await github(`commits/${GITHUB_SHA}/check-runs?check_name=Mintlify%20Deployment`);
    const run = check_runs[0];
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error(`Mintlify deployment: ${run.conclusion}`);
      return;
    }
    await sleep(15);
  }
  throw new Error('Mintlify did not publish this commit within 15 minutes');
}

const isCommit = (ref) => {
  try { git('cat-file', '-e', `${ref}^{commit}`); return true; } catch { return false; }
};

async function baseCommit() {
  if (BASE) {
    if (!isCommit(BASE)) throw new Error(`BASE is not a commit here: ${BASE}`);
    return BASE;
  }
  const { workflow_runs } = await github('actions/workflows/indexnow.yml/runs?branch=main&event=push&status=success&per_page=1');
  const last = workflow_runs[0]?.head_sha;
  return [last, BEFORE, 'HEAD~1'].find((ref) => ref && isCommit(ref));
}

// tutorials/index.mdx is served at /docs/tutorials
const urlFor = (file) => `${DOCS}/${file.replace(/\.mdx?$/, '').replace(/(^|\/)index$/, '')}`.replace(/\/$/, '');

// An operation with everything it refers to written out, so a change in a shared schema counts.
function expand(node, spec, seen = []) {
  if (Array.isArray(node)) return node.map((item) => expand(item, spec, seen));
  if (!node || typeof node !== 'object') return node;
  const ref = node.$ref;
  if (typeof ref === 'string' && ref.startsWith('#/')) {
    if (seen.includes(ref)) return ref;
    const target = ref.slice(2).split('/').reduce((at, key) => at?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], spec);
    return expand(target, spec, [...seen, ref]);
  }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, expand(value, spec, seen)]));
}

function changedPages(base) {
  const changed = new Set();
  const deleted = new Set();
  const snippets = [];
  const files = git('ls-files', '*.mdx', '*.md').split('\n').filter(Boolean);
  const text = Object.fromEntries(files.map((file) => [file, readFileSync(file, 'utf8')]));

  for (const line of git('diff', '--name-status', '--no-renames', base, 'HEAD').split('\n').filter(Boolean)) {
    const [status, file] = line.split('\t');
    if (/^_?snippets\//.test(file)) snippets.push(file);
    else if (/\.mdx?$/.test(file)) (status === 'D' ? deleted : changed).add(urlFor(file));
    else if (file === 'openapi.json' && status === 'M') {
      const [before, after] = [git('show', `${base}:openapi.json`), readFileSync(file, 'utf8')].map(JSON.parse.bind(JSON));
      for (const page of files) {
        const [, method, path] = text[page].match(/^openapi:\s*["']?(?:\S+\s+)?([A-Z]+)\s+(\/[^"'\s]*)/m) ?? [];
        if (!method) continue;
        const [was, is] = [before, after].map((spec) => JSON.stringify(expand(spec.paths?.[path]?.[method.toLowerCase()], spec)));
        if (was !== is) changed.add(urlFor(page));
      }
    }
  }
  for (const snippet of snippets) {
    for (const page of files) if (text[page].includes(`/${snippet}`)) changed.add(urlFor(page));
  }
  return { changed: [...changed], deleted: [...deleted] };
}

// Pages in the sitemap that load and allow indexing. A new page can take a moment to appear.
async function indexable(urls) {
  let listed = [];
  for (let i = 0; i < 5; i++) {
    if (i) await sleep(15);
    const res = await get(`${DOCS}/sitemap.xml`);
    if (!res.ok) continue;
    const sitemap = new Set([...(await res.text()).matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]));
    listed = urls.filter((url) => sitemap.has(url));
    if (listed.length === urls.length) break;
  }
  for (const url of urls) if (!listed.includes(url)) console.log(`  left out, not in the sitemap: ${url}`);

  const ready = [];
  for (const url of listed) {
    const res = await get(url, { redirect: 'manual' });
    const robots = `${res.headers.get('x-robots-tag') ?? ''} ${(await res.text()).match(/<meta[^>]*name="robots"[^>]*>/i)?.[0] ?? ''}`;
    if (res.status !== 200 || /noindex/i.test(robots)) console.log(`  left out, HTTP ${res.status}${/noindex/i.test(robots) ? ', noindex' : ''}: ${url}`);
    else ready.push(url);
  }
  return ready;
}

if (GITHUB_TOKEN) await waitForMintlify();
const base = GITHUB_TOKEN ? await baseCommit() : BASE || 'HEAD~1';
const { changed, deleted } = changedPages(base);
console.log(`Since ${base}: ${changed.length} page(s) changed, ${deleted.length} removed`);

// Removed pages are sent too, so search engines drop them or follow their redirect.
const urlList = [...(changed.length ? await indexable(changed) : []), ...deleted];
for (const url of urlList) console.log(`  ${url}`);

if (!urlList.length) console.log('Nothing to submit');
else if (dryRun) console.log(`Dry run: ${urlList.length} page(s) not submitted`);
else {
  const live = await get(KEY_URL);
  if (!live.ok || (await live.text()).trim() !== KEY) throw new Error(`The IndexNow key is not live at ${KEY_URL}`);
  const res = await get('https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ host: 'print.app', key: KEY, keyLocation: KEY_URL, urlList }),
  });
  if (!res.ok) throw new Error(`IndexNow refused: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  console.log(`Submitted ${urlList.length} page(s), HTTP ${res.status}`);
}
