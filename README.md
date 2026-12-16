# ⚖️ Balança

> Web Bluetooth client for cheap body-fat scales (the ones bundled with the awful
> "OKOK" app) — no ads, no accounts, no cloud. **Weight goes straight from the scale
> to your browser, and the history never leaves your device.**

[![Deploy with Vercel](https://img.shields.io/badge/deploy-Vercel-black)](https://vercel.com)
![No dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![License](https://img.shields.io/badge/license-MIT-blue)

**Demo**: https://balanca-eosin.vercel.app

## Why

I bought a cheap Bluetooth body-fat scale on Shopee. It required the vendor app —
OKOK International — which is stuffed with ads and wants an account. So this happened:
a single-page app that talks to the scale directly, keeps everything local, and ships
as a PWA.

## Features

- 📡 **Broadcast + GATT**: listens to scale advertisements (OKOK V20 / V11 / VF0 / C0)
  and also handles GATT scales (Chipsea, QN/FITINDEX, standard Weight Scale Service)
- 🔒 **Device pinning**: remembers your scale via `navigator.bluetooth.getDevices()` —
  one-tap reconnect forever
- 🕵️ **Identity check**: OKOK C0 frames embed the scale's own MAC; the app verifies it,
  so you can't accidentally track the neighbor's scale
- 📊 **History**: grouped by month with averages and deltas, SVG chart with period
  selector (7d/30d/90d/1y/all), CSV export
- 🧪 **Honest body composition**: when impedance (Z) is real, computes fat/water/
  muscle/BMR/visceral/bone with the same formulas the vendor app uses. When it's a
  firmware placeholder, it says so and falls back to a clearly labeled anthropometric
  estimate (Deurenberg). No fake numbers dressed as science
- 📴 **PWA**: installable, works offline, history in `localStorage`

## Compatibility

Web Bluetooth exists only in **Chrome/Edge (Android + desktop)**. Any "browser" inside
another app (Instagram, Shopee, Samsung Internet…) won't have the full API set — the
app detects this and tells you. **iOS: not possible** (WebKit has no Web Bluetooth;
every iOS browser is WebKit inside).

For broadcast-only scales, the 📡 scanner mode (optional `requestLEScan` experimental
flag) finds the scale by its embedded MAC — no pairing dialog at all.

## Protocols supported

| Protocol | BLE service / mode | Typical scales |
| --- | --- | --- |
| Chipsea ("OKOK International") | GATT `0xFFF0` | Most Shopee/AliExpress scales with the OKOK app |
| OKOK broadcast (V20/V11/VF0/C0) | advertisements only | OKOK-family scales that never connect |
| QN / FITINDEX | GATT `0xFFE0`/`0xFFF0` | Renpho, Etekcity, Arboleaf, Fitindex… |
| Weight Scale Service | GATT `0x181B` (standard) | Standard-compliant scales |

Protocol details come from the reverse-engineering documented by
[openScale](https://github.com/oliexdev/openScale) (GPL). The parsers here were
implemented from that documentation and are covered by a separate open decoder
(`protocol.js`).

## Run it

```sh
npx serve .        # any static server; Bluetooth needs localhost or HTTPS
```

## Deploy (Vercel)

```sh
vercel --prod
```

Static site, no build step, no backend.

## Project layout

```
index.html     UI (styles inline, pt-BR)
protocol.js    pure BLE frame decoders + OKOK v2 formulas (node-testable)
app.js         Bluetooth glue, history, charts, PWA registration
sw.js          offline cache
manifest.json  PWA manifest
```

## Honest notes on "body composition"

- **Actually measured**: weight (load cells) and impedance (a tiny current through
  your body, when your bare feet are on the electrodes)
- **Computed**: fat %, water %, muscle %, visceral fat, BMR, bone mass, metabolic age —
  regression formulas, in the vendor app and everywhere else
- Use them for **trends** (same person, same conditions), not as clinical truth

## License

[MIT](LICENSE) — protocol knowledge learned from openScale's community work. If this
saved you from the OKOK app, consider starring openScale, it deserves it.
