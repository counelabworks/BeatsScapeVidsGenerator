// Minimal Backblaze B2 helpers for Vercel serverless (signed downloads + file probe).
// Multi-bucket: B2_* (d1) → B2_D2_* (d2) → B2_D3_* (d3). Keep in sync with repo root lib/b2.js + .env.
/** @type {Map<string, { at:number, auth:any, bucketId:string }>} */
const sessionCache = new Map();

function env(name, fallback){
  const v = String(process.env[name] ?? fallback ?? '').trim();
  return v;
}

function destinations(){
  const defaultPrefix = env('B2_PREFIX', 'recordings').replace(/^\/+|\/+$/g, '');
  const slots = [
    { id: 'd1', keyId: 'B2_KEY_ID', appKey: 'B2_APP_KEY', bucket: 'B2_BUCKET', prefix: 'B2_PREFIX', publicBase: 'B2_PUBLIC_BASE' },
    { id: 'd2', keyId: 'B2_D2_KEY_ID', appKey: 'B2_D2_APP_KEY', bucket: 'B2_D2_BUCKET', prefix: 'B2_D2_PREFIX', publicBase: 'B2_D2_PUBLIC_BASE' },
    { id: 'd3', keyId: 'B2_D3_KEY_ID', appKey: 'B2_D3_APP_KEY', bucket: 'B2_D3_BUCKET', prefix: 'B2_D3_PREFIX', publicBase: 'B2_D3_PUBLIC_BASE' },
  ];
  const list = slots.map((s) => {
    const keyId = env(s.keyId);
    const appKey = env(s.appKey);
    const bucket = env(s.bucket);
    const prefix = env(s.prefix, defaultPrefix).replace(/^\/+|\/+$/g, '');
    const publicBase = env(s.publicBase).replace(/\/$/, '');
    const ready = !!(keyId && appKey && bucket);
    return { id: s.id, keyId, appKey, bucket, prefix, publicBase, ready };
  }).filter((d) => d.ready);
  // Prefer B2_PRIMARY_DEST (e.g. d2) when scanning / signing without a meta hint.
  const pref = env('B2_PRIMARY_DEST', env('B2_PREFERRED_DEST', '')).toLowerCase();
  if (!pref || pref === list[0]?.id) return list;
  const hit = list.findIndex((d) => d.id === pref || d.bucket === pref);
  if (hit <= 0) return list;
  return list.slice(hit).concat(list.slice(0, hit));
}

function cfg(){
  const dests = destinations();
  const signedTtl = Math.max(60, +env('B2_SIGNED_TTL', '604800') || 604800);
  const primary = dests[0] || { id: 'd1', keyId: '', appKey: '', bucket: '', prefix: 'recordings', publicBase: '', ready: false };
  return {
    ready: dests.length > 0,
    destinations: dests,
    signedTtl,
    keyId: primary.keyId,
    appKey: primary.appKey,
    bucket: primary.bucket,
    prefix: primary.prefix,
    publicBase: primary.publicBase,
  };
}

function objectKeyFor(dest, fileName){
  const base = String(fileName || '').replace(/^\/+/, '');
  return dest.prefix ? `${dest.prefix}/${base}` : base;
}

function objectKey(fileName){
  const dest = destinations()[0];
  return objectKeyFor(dest || { prefix: env('B2_PREFIX', 'recordings') }, fileName);
}

function encodeBzFileName(key){
  return String(key).split('/').map(encodeURIComponent).join('/');
}

async function authorizeDest(dest, force){
  if (!dest || !dest.ready) throw new Error('B2 destination is not configured');
  const cached = sessionCache.get(dest.id);
  if (!force && cached && cached.auth && Date.now() - cached.at < 20 * 60 * 60 * 1000) return cached;
  const basic = Buffer.from(`${dest.keyId}:${dest.appKey}`).toString('base64');
  const res = await fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
    headers: { Authorization: `Basic ${basic}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `B2 authorize failed (${res.status}) on ${dest.id}/${dest.bucket}`);
  const list = await fetch(`${body.apiUrl}/b2api/v2/b2_list_buckets`, {
    method: 'POST',
    headers: { Authorization: body.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: body.accountId, bucketName: dest.bucket }),
  });
  const listed = await list.json().catch(() => ({}));
  if (!list.ok) throw new Error(listed.message || `B2 list buckets failed (${list.status}) on ${dest.id}/${dest.bucket}`);
  const bucket = (listed.buckets || []).find((b) => b.bucketName === dest.bucket);
  if (!bucket) throw new Error(`B2 bucket not found: ${dest.bucket} (${dest.id})`);
  const session = { at: Date.now(), auth: body, bucketId: bucket.bucketId };
  sessionCache.set(dest.id, session);
  return session;
}

async function fileExistsOnDest(dest, key){
  const session = await authorizeDest(dest);
  const res = await fetch(`${session.auth.apiUrl}/b2api/v2/b2_list_file_names`, {
    method: 'POST',
    headers: { Authorization: session.auth.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucketId: session.bucketId,
      prefix: key,
      maxFileCount: 10,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `B2 list failed (${res.status}) on ${dest.id}`);
  return !!(body.files || []).find((f) => f && f.fileName === key);
}

async function downloadTextFromDest(dest, key){
  const session = await authorizeDest(dest);
  const url = `${session.auth.downloadUrl}/file/${encodeURIComponent(dest.bucket)}/${encodeBzFileName(key)}`;
  const res = await fetch(url, {
    headers: { Authorization: session.auth.authorizationToken },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`B2 download failed (${res.status}) on ${dest.id}`);
  return res.text();
}

async function signedDownloadUrlOnDest(dest, key){
  if (!dest || !key) return null;
  if (dest.publicBase) return `${dest.publicBase}/${encodeBzFileName(key)}`;
  const session = await authorizeDest(dest);
  const c = cfg();
  const auth = await fetch(`${session.auth.apiUrl}/b2api/v2/b2_get_download_authorization`, {
    method: 'POST',
    headers: { Authorization: session.auth.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      bucketId: session.bucketId,
      fileNamePrefix: key,
      validDurationInSeconds: c.signedTtl,
    }),
  });
  const meta = await auth.json().catch(() => ({}));
  if (!auth.ok) throw new Error(meta.message || `B2 download auth failed (${auth.status}) on ${dest.id}`);
  const base = `${session.auth.downloadUrl}/file/${encodeURIComponent(dest.bucket)}/${encodeBzFileName(key)}`;
  return `${base}?Authorization=${encodeURIComponent(meta.authorizationToken)}`;
}

// Prefer dest hinted by meta.b2Dest / meta.b2Bucket, else scan d1→d2→d3.
function orderDests(meta){
  const list = destinations();
  if (!list.length) return [];
  const hint = (meta && (meta.b2Dest || meta.b2Bucket)) || '';
  if (!hint) return list;
  const hit = list.findIndex((d) => d.id === hint || d.bucket === hint);
  if (hit <= 0) return list;
  return list.slice(hit).concat(list.slice(0, hit));
}

async function findMeta(safe){
  const errors = [];
  for (const dest of destinations()) {
    const metaKey = objectKeyFor(dest, `${safe}.json`);
    try {
      const raw = await downloadTextFromDest(dest, metaKey);
      if (!raw) continue;
      const meta = JSON.parse(raw);
      return { meta, dest };
    } catch (e) {
      errors.push(`${dest.id}: ${e.message || e}`);
    }
  }
  return { meta: null, dest: null, errors };
}

async function findVideo(safe, meta){
  const errors = [];
  for (const dest of orderDests(meta)) {
    const videoKey = objectKeyFor(dest, `${safe}.mp4`);
    try {
      const ready = await fileExistsOnDest(dest, videoKey);
      if (!ready) continue;
      const url = await signedDownloadUrlOnDest(dest, videoKey);
      return { dest, videoKey, url };
    } catch (e) {
      errors.push(`${dest.id}: ${e.message || e}`);
    }
  }
  return { dest: null, videoKey: null, url: null, errors };
}

// Preprint receipt IDs: {num:03d}{6chars} e.g. 010s4eprp. Legacy name_number IDs still accepted.
const ID_RE = /^(?:[0-9]{3}[a-z0-9]{6,12}|[a-z0-9]+(?:-[a-z0-9]+)*_[0-9]{1,16})$/;

async function resolveTrack(id){
  const safe = ID_RE.test(String(id || '')) ? id : null;
  if (!safe) {
    const err = new Error('Invalid id');
    err.status = 400;
    throw err;
  }
  const c = cfg();
  if (!c.ready) {
    const err = new Error('Download site is missing B2 credentials');
    err.status = 503;
    throw err;
  }

  const { meta } = await findMeta(safe);
  const found = await findVideo(safe, meta);
  if (!found.url) {
    return {
      status: 'pending',
      id: safe,
      name: (meta && meta.name) || '',
      genreName: (meta && meta.genreName) || '',
      ts: (meta && meta.ts) || null,
      hasFile: false,
      cloud: true,
      b2Dest: (meta && (meta.b2Dest || meta.b2Bucket)) || '',
    };
  }

  return {
    status: 'ready',
    id: safe,
    name: (meta && meta.name) || safe.split('_')[0] || 'Mix',
    genreName: (meta && meta.genreName) || '',
    ts: (meta && meta.ts) || null,
    hasFile: true,
    video: true,
    cloud: true,
    url: found.url,
    urlExpiresIn: c.signedTtl,
    b2Dest: found.dest.id,
    b2Bucket: found.dest.bucket,
  };
}

module.exports = { cfg, resolveTrack, objectKey, destinations };
