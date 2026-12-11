#!/usr/bin/env node
// One-shot: allow the guest download site to fetch signed B2 videos (so the browser can cache them).
// Usage: node scripts/set-b2-cors.js
const fs = require('fs');
const path = require('path');

function loadEnv(){
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!(key in process.env)) process.env[key] = val;
  }
}

function dests(){
  const slots = [
    { id: 'd1', keyId: 'B2_KEY_ID', appKey: 'B2_APP_KEY', bucket: 'B2_BUCKET' },
    { id: 'd2', keyId: 'B2_D2_KEY_ID', appKey: 'B2_D2_APP_KEY', bucket: 'B2_D2_BUCKET' },
    { id: 'd3', keyId: 'B2_D3_KEY_ID', appKey: 'B2_D3_APP_KEY', bucket: 'B2_D3_BUCKET' },
  ];
  return slots.map((s) => ({
    id: s.id,
    keyId: String(process.env[s.keyId] || '').trim(),
    appKey: String(process.env[s.appKey] || '').trim(),
    bucket: String(process.env[s.bucket] || '').trim(),
  })).filter((d) => d.keyId && d.appKey && d.bucket);
}

const ORIGINS = [
  'https://beats-scape-blush.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

async function authorize(dest){
  const basic = Buffer.from(`${dest.keyId}:${dest.appKey}`).toString('base64');
  const res = await fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
    headers: { Authorization: `Basic ${basic}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.message || `authorize failed (${res.status})`);
  return body;
}

async function applyCors(dest){
  const auth = await authorize(dest);
  const list = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_buckets`, {
    method: 'POST',
    headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId: auth.accountId, bucketName: dest.bucket }),
  });
  const listed = await list.json().catch(() => ({}));
  if (!list.ok) throw new Error(listed.message || `list_buckets failed (${list.status})`);
  const bucket = (listed.buckets || []).find((b) => b.bucketName === dest.bucket);
  if (!bucket) throw new Error(`bucket not found: ${dest.bucket}`);

  const corsRules = [{
    corsRuleName: 'beatsDownloadCache',
    allowedOrigins: ORIGINS,
    allowedOperations: ['b2_download_file_by_name', 'b2_download_file_by_id'],
    allowedHeaders: ['authorization', 'range'],
    exposeHeaders: [
      'x-bz-content-sha1', 'x-bz-file-name', 'content-type',
      'accept-ranges', 'content-range', 'content-length', 'etag',
    ],
    maxAgeSeconds: 86400,
  }];

  const upd = await fetch(`${auth.apiUrl}/b2api/v2/b2_update_bucket`, {
    method: 'POST',
    headers: { Authorization: auth.authorizationToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accountId: auth.accountId,
      bucketId: bucket.bucketId,
      corsRules,
    }),
  });
  const out = await upd.json().catch(() => ({}));
  if (!upd.ok) throw new Error(out.message || `update_bucket failed (${upd.status})`);
  console.log(`OK ${dest.id}/${dest.bucket} — CORS for ${ORIGINS.join(', ')}`);
}

loadEnv();
(async () => {
  const list = dests();
  if (!list.length) throw new Error('No B2 destinations in .env');
  for (const dest of list) {
    try { await applyCors(dest); }
    catch (e) { console.error(`FAIL ${dest.id}/${dest.bucket}:`, e.message || e); }
  }
})().catch((e) => { console.error(e); process.exit(1); });
