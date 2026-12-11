# TURN BEATS INTO ART — URL / vids generator

Guest download site for **`HOSTING.mode = 'vercel'`**.

Local mixer records → uploads to Backblaze → guest QR opens this site → signed play/download URL.

## Page

- Background: `public/img/bgA.png` (portrait) · `public/img/bgA(Landscape).png` (landscape)
- Brand: “TURN BEATS INTO ART” in bold IQOS (`public/fonts/`)
- IQOS invite → [iqos.com](https://www.iqos.com/)

## Deploy

```bash
cd url-vids-generator
npx vercel
```

Set the **same** `B2_*` / `B2_D2_*` / `B2_D3_*` env vars as the main app (see `.env.example`).
Uploads fail over across up to 3 buckets; this guest site looks up the mp4 in the same order.

Then put the production URL into root `config.js`:

```js
HOSTING: {
  mode: 'vercel',
  autoFunnel: false,
  downloadBase: 'https://your-deployment.vercel.app',
},
```

Restart `npm start` and regenerate preprint QRs.
