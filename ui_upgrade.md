# Home UI Redesign + MoE Hardware Fit Calculator

**Status:** Implemented and verified 2026-12-23 — see §7 for verification results. Ready to deploy.
**Scope:** `index.html`, new `css/home-redesign.css`, new `js/hardware-calculator.js`, and the hardware estimator in `js/premium-app.js`.
**Non-goals:** No changes to the model data pipeline, model detail pages, blog posts, or GitHub Actions.

---

## 1. Audit of the current homepage

### 1.1 Visual / UX problems

- **Three stacked navigation layers before content**: a black `main-nav`, a glowing "Powered by GGUF Loader" banner, then a dense header with logo, stats, search and theme toggle. The first screen is mostly chrome.
- **Generic hero**: centered title "Local AI Zone", a paragraph, and a green "Need Help?" button. It does not say what the site is for or what a visitor can do in the first five seconds.
- **Inconsistent visual language**: blue gradients from `premium-styles.css`, green accents from `custom.css`, emoji icons, neon glow on the GGUF banner, and dark-theme overrides in `theme-overrides.css` all compete. Cards have heavy gradients and nested boxes.
- **Dated/weak content hierarchy**: "Get Started" is three equal buttons with emoji; "Trending Now: August 2026" is stale in December 2026; the Jynuu spotlight mixes inline styles with global CSS.
- **Catalog friction**: filters are a 7-control grid of browser-default selects inside a heavy panel; model cards are tall, noisy, and repeat six metadata boxes plus four buttons. The page loads 60 cards at once with no visual rhythm.
- **Mobile**: header duplicates the full brand twice, floating Instagram pill and contact bubble cover content, filter controls wrap awkwardly.

### 1.2 Calculator audit

There is no standalone interactive calculator on the homepage. The only "calculator" is `PremiumGGUFApp.generateHardwareRequirements(model)` in `js/premium-app.js`:

```js
if (fileSizeGB > 20) { cpu = '8+'; ram = '32GB'; gpu = 'Req'; }
else if (fileSizeGB > 10) { cpu = '6+'; ram = '16GB'; gpu = 'Opt'; }
else if (fileSizeGB > 5)  { cpu = '4+'; ram = '8GB';  gpu = 'Opt'; }
```

Problems:

1. **File size alone is not a hardware model.** It ignores total vs active parameters, quantization bits-per-weight, KV cache, context length, and where weights can live (VRAM → RAM → NVMe).
2. **A 249 GB MoE and a 249 GB dense model get the same answer.** A 748B/16B-active MoE can stream from NVMe and run on an 8 GB GPU + 64 GB RAM; a dense model of the same size effectively cannot.
3. **`minRamGB` in `gguf_models.json` is unreliable for MoE.** Examples: `Inkling Small` BF16 161.7 GB is tagged `minRamGB: 32`; `DeepSeek V4.1 Flash` 20.7 GB is tagged `16`; `GLM 4.7 Flash` 30B-A3B Q8 33.5 GB is tagged `128`. The card should derive its hint from the selected file, not blindly trust that field.
4. **Legacy KV assumptions overstate memory by orders of magnitude.** Old rules (e.g. "1M context needs 175–512 GB of KV cache") assume BF16 MHA/GQA with per-layer full caches. DeepSeek V4.1 Flash stores **890 bytes/token** (CSA2 + cross-layer reuse + FP4 MXFP4 KV + SWA bounded replay), i.e. **~0.89 GB for 1M tokens**; V4 Flash is 3,456 bytes/token (~3.2 GiB at 1M); DeepSeek V1 MHA was ~389 KB/token. The calculator must use per-token KV profiles, not a blanket percentage.
5. **No SSD-streaming path.** The old logic never models weights that stay on NVMe and are read as experts are routed, so >48 GB MoE models are presented as impossible instead of "runs, here is the trade-off".
6. **No RAM-only path.** A user with a strong CPU and 128–256 GB RAM (no discrete GPU) cannot see weights + KV cache resident in RAM, or the slower DDR-bandwidth-bound decode.
7. **No hardware input at all.** The visitor cannot say "I have 8 GB VRAM and 64 GB RAM"; the site only guesses from file size.

---

## 2. Design direction

### 2.1 Concept: "Technical editorial, local-first"

A calm warm-paper canvas, deep ink hero, and a single electric lime accent. The page should feel like a well-set engineering magazine rather than a SaaS template. The calculator is the centerpiece, not an afterthought.

### 2.2 Design tokens (CSS custom properties, scoped to `body.home-v2`)

| Token | Light | Dark |
|---|---|---|
| `--h-bg` | `#f4f5ef` | `#080c0a` |
| `--h-surface` | `#ffffff` | `#101713` |
| `--h-surface-2` | `#eceee6` | `#16201b` |
| `--h-ink` | `#0d1411` | `#eef4ec` |
| `--h-muted` | `#5a665f` | `#96a59c` |
| `--h-line` | `#d9ded3` | `#24322b` |
| `--h-line-strong` | `#bcc5b8` | `#33463c` |
| `--h-accent` | `#c8f169` | `#c8f169` |
| `--h-hero` | `#0b1210` | `#070b09` |
| `--h-blue` | `#6f9bff` | `#6f9bff` |

- **Typography:** `Space Grotesk` for display/headings and numeric readouts, `Inter` for body, `JetBrains Mono` for eyebrows, labels and formulas. Load via one Google Fonts request; keep system fallbacks.
- **Shape:** 16–24 px radii, 1 px borders, almost no heavy shadows. The results panel and footer stay dark in both themes (a "console" surface).
- **Motion:** subtle 150–250 ms hover lifts and bar-width transitions; respect `prefers-reduced-motion`.
- **Dark mode:** all new components use tokens keyed off `html[data-theme='dark']`; verified with screenshots in both themes.

### 2.3 Information architecture (top → bottom)

1. **Slim announcement strip** — GGUF Loader attribution, compact, collapses on scroll (keeps `#gguf-banner` + `.hidden` behavior used by `premium-app.js`).
2. **Sticky header** — new cube mark + "Local AI Zone", primary nav (Models, Hardware fit, Blog, About, Need help?), compact search (`#model-search`, `⌘K`), circular theme toggle (`#theme-toggle-button`). No duplicate black nav bar.
3. **Hero (dark panel)** — left: eyebrow, headline *"Run frontier AI on the hardware you already own."*, subcopy, two CTAs ("Explore 17,000+ models" → catalog, "Size your hardware" → calculator), live stats (models, updated date, MoE count, 0.89 GB KV at 1M). Right: a static "fit card" showing the default DeepSeek V4.1 Flash example (8 GB VRAM / 64 GB RAM / 191.7 GB streamed / 0.89 GB KV / ~5 tok/s). This makes the page's thesis visible immediately.
4. **Hardware Fit Calculator** (`#hardware-calculator`) — presets, 3 input panels, sticky dark results panel, transparent method notes.
5. **Runtime picker** — three compact cards (Ollama, GGUF Loader, LM Studio) with inline SVG icons instead of emoji.
6. **Trending** — editorial grid: first card featured 2×2, remaining 8 fill a 3×4 grid; remove stale month from heading.
7. **Example project (Jynuu)** — split card with framed screenshot, check-list bullets, GitHub/Website buttons.
8. **Catalog** (`#catalog`) — clean toolbar filters, compact result header, redesigned model cards, minimal pagination.
9. **Footer** — dark, real links (catalog, calculator, blog, about, services, traffic, GitHub, RSS), three stat tiles, disclaimer.

All JS hooks are preserved: `#model-search`, `#theme-toggle-button`, `#mobile-header-toggle`, `#header-content`, `#model-count-display`, `#data-timestamp`, `#loading-screen`, `#loading-model-count`, `#gguf-banner`, `#clear-filters-btn`, `#filter-controls`, all filter IDs, `#active-filters`, `#results-count`, `#model-grid`, `#pagination-container`, `#notification-container`, `#contact-tab-button`, `#contact-form-panel`.

---

## 3. Hardware Fit Calculator specification

### 3.1 Goals

- **Accurate memory accounting** for MoE and dense models across **VRAM, system RAM, and NVMe SSD streaming**.
- **Model the real-world 100B+ cases:** 8 GB VRAM + 64 GB RAM + NVMe streaming; CPU-only + large RAM (weights and KV cache in RAM); unified memory (Apple Silicon / Strix Halo); full-VRAM fit.
- **Modern KV cache math:** per-token byte profiles, defaulting to DeepSeek V4.1 Flash's 890 B/token (≈0.89 GB at 1M tokens). Legacy GQA/MHA profiles remain selectable to show the contrast.
- **Fast:** pure O(1) arithmetic, no network or JSON dependency, recalculates on `input` in under 1 ms.
- **Honest:** clearly labeled estimates with assumptions, a method disclosure, and measured reference points.

### 3.2 Inputs

| Group | Control | Notes |
|---|---|---|
| Model | Preset | DeepSeek V4.1 Flash, DeepSeek V4 Flash, Qwen4 35B A3B, Qwen3-Coder 30B A3B, 235B A22B class, generic 100B A10B, Custom |
| Model | Total params (B) | Stored weights, including Engram/embeddings where relevant |
| Model | Active params / token (B) | Equals total for dense; 3–55 for MoE |
| Model | Quantization | IQ1_S 1.75 bpw → BF16 16 bpw (UD variants included) |
| Model | Weight size (GB) | Auto = `total × bpw / 8 × 1.01`; editable for real GGUF file sizes; presets use measured build sizes (249 GB for DeepSeek V4.1 IQ2_XXS) |
| Workload | Context window | 2,048 – 4,194,304 tokens, log slider + number input + 8K/32K/128K/1M chips |
| Workload | KV profile | CSA2+FP4 890 B/token; DeepSeek V4 MLA 3,456 B/token; MLA+FP8 35,136 B/token; GQA+FP8 98,304 B/token; GQA+BF16 196,608 B/token; MHA+BF16 524,288 B/token; linear/hybrid fixed 0.05 GB; custom |
| Workload | Bytes per token | Editable; selecting a profile fills it; editing switches to custom |
| Hardware | Placement | `auto` (VRAM → RAM → SSD), `gpu` (VRAM only), `cpu` (RAM + SSD, GPU ignored), `unified` (shared RAM pool) |
| Hardware | GPU preset / VRAM / GPU bandwidth | None, GTX 1660 6GB, RTX 3060 12GB, RTX 4060 Ti 16GB, RTX 3090 24GB, RTX 4090 24GB, RTX 5090 32GB, RTX PRO 6000 96GB, A100 80GB, H100 80GB, custom |
| Hardware | System RAM / RAM bandwidth | 8–1024 GB; bandwidth in GB/s (dual-channel DDR4-3200 = 51, DDR5-6000 = 90–96, quad-channel ≈ 200, unified LPDDR5X ≈ 256, server ≈ 400) |
| Hardware | SSD read speed / free space | SATA 0.55, PCIe 3 3.5, PCIe 4 7, PCIe 5 14 GB/s; free space check |
| Scenarios | Quick hardware chips | 8GB+32GB, 8GB+64GB, 24GB+64GB, CPU-only 128GB, 128GB unified, Server 512GB |

### 3.3 Calculation model

All capacities in decimal GB (1 GB = 10⁹ bytes); displayed to 1 decimal.

**Weights**

- `W = weightGB` (actual file/build size; or `totalB × bpw / 8 × 1.01`).
- `A = W × activeB / totalB` = weight bytes read per generated token (the decode bandwidth floor).
- `isMoE = activeB < 0.9 × totalB`.

**KV cache**

- `K = bytesPerToken × context / 1e9` (or fixed 0.05 GB for linear/hybrid).
- Reference points: DeepSeek V4.1 Flash `890 B/token → 0.89 GB @ 1M`; V4 Flash `3,456 B/token → 3.46 GB @ 1M`; legacy GQA-8 BF16 `196,608 B/token → 196.6 GB @ 1M`; MHA BF16 `524,288 B/token → 524.3 GB @ 1M`. The UI shows both bytes/token and total, so "1M ≈ 1 GB" is visible and old assumptions are exposed as such.

**Reserves**

- `vramReserve = vram > 0 ? clamp(0.08 × vram, 0.6, 2.0) + 0.4 : 0` (display, compositor, CUDA context, compute buffers).
- `usableVRAM = max(0, vram − vramReserve)`.
- `osReserve = clamp(0.20 × ram, 2.5, 24)`; `usableRAM = max(0, ram − osReserve)`.

**Placement**

- `auto`:
  1. Put KV in VRAM if `K ≤ 0.6 × usableVRAM`; else in RAM if `K ≤ usableRAM`; else KV overflow (infeasible).
  2. Fill VRAM with weights up to remaining usable VRAM.
  3. Fill RAM with remaining weights up to remaining usable RAM.
  4. Remainder `ssdW` streams from SSD.
- `gpu`: all `W + K` must fit usable VRAM; otherwise report the exact VRAM shortfall.
- `cpu`: VRAM ignored; KV in RAM if it fits; weights fill remaining RAM; remainder streams from SSD.
- `unified`: pool = RAM, reserve = `clamp(0.20 × ram, 3, 24)`, KV and weights share the pool, overflow streams from SSD, speed uses RAM bandwidth.
- Storage check: `freeSSD ≥ W` always required (the GGUF file must exist on disk); otherwise report the free-space shortfall.

**Decode speed estimate (single stream, order-of-magnitude)**

- Effective SSD random-read bandwidth for routed experts: `ssdEff = min(0.55 × ssdRead, 5.0)` GB/s (PCIe 4 → 3.85, PCIe 5 → 5.0, PCIe 3 → 1.93).
- MoE hot-expert cache: fraction of active reads still on SSD is `(ssdW / W)^2.5`; the rest splits between RAM and VRAM in proportion to resident weights. This models skewed routing (hot experts stay resident), which is why adding RAM helps more than a faster SSD.
- Dense streaming: active reads on SSD are `A × ssdW / W` (no expert reuse; every layer's weights are needed every token) — deliberately punitive and flagged as impractical.
- `t = vramActive/vramBW + ramActive/ramBW + ssdActive/ssdEff` seconds per weight pass.
- `tok/s = (1/t) × specMult × efficiency`:
  - MoE, no SSD: `specMult 1.5`, `efficiency 0.35`.
  - MoE, SSD streaming: `specMult 6.0`, `efficiency 0.65` (calibrated against the measured DeepSeek V4.1 Flash IQ2_XXS table below).
  - Dense: `specMult 1.0`, `efficiency 0.50`.
- Displayed as `~N tok/s` with a `±40%` note and the bottleneck tier. Speed is never shown as a guarantee; if the configuration is infeasible, speed is `—`.

**Measured calibration points (DeepSeek V4.1 Flash 1214, 249 GB IQ2_XXS, from the site's December 2026 guide)**

| Machine | Decode | Calculator intent |
|---|---|---|
| RTX 3060 12GB + 32GB RAM | 6 tok/s | ~4–6 tok/s |
| RTX 3090 24GB + 64GB RAM | 15 tok/s | ~6–10 tok/s (same order, conservative) |
| RTX 5090 32GB + 64GB RAM | 31 tok/s | ~8–12 tok/s (conservative; DSpark acceptance varies) |
| DGX Spark 128GB unified | 46 tok/s | ~20–35 tok/s (conservative) |
| 128GB unified, UD-Q4_K_XL 506.9GB | 4.5–5 tok/s | dense-ish SSD streaming warning path |

The memory numbers are the contract; speed is an explicitly rough band that moves in the right direction (more RAM, faster NVMe, better GPU → faster).

### 3.4 Outputs

- **Verdict**: "Fits fully in VRAM" / "Fits in RAM + VRAM" / "Runs with SSD streaming" / "Runs from system RAM" / "Won't fit — short by X GB".
- **KPI cards** (2×2):
  - VRAM: `used / total`, split weights + KV, reserve note, meter.
  - RAM: `used / total`, weights + KV + OS/runtime reserve, meter.
  - SSD: streamed GB, free-space check, per-token read estimate, meter.
  - KV cache: GB at chosen context, bytes/token, comparison to legacy MHA at the same context (e.g. "~589× smaller than MHA BF16").
- **Weight placement bar**: VRAM / RAM / SSD segments with GB and %.
- **Decode estimate**: `~N tok/s`, range note, bottleneck.
- **Advice**: concrete upgrade math, e.g. "Add 192 GB RAM (to 256 GB) to keep every weight in memory and remove SSD streaming"; "KV cache is in RAM — add X GB VRAM to move attention to the GPU"; "Reduce context to X tokens to fit KV in RAM"; "Switch to IQ2_XXS to save X GB".
- **Method disclosure** (`<details>`): formulas, constants, calibration references, and the "estimates, not guarantees" caveat.

### 3.5 Model card estimator (catalog)

Replace `generateHardwareRequirements` with `HardwareCalc.estimateCard(fileSizeBytes, { isMoE })` when available (keep the old heuristic as a no-op fallback):

- `need = weightGB + 2` (runtime overhead; KV is small under modern profiles at typical chat contexts).
- Standard capacity ladder: ≤8 → `VRAM 8GB · RAM 16GB`; ≤12 → `12GB / 16GB`; ≤16 → `16GB / 32GB`; ≤24 → `24GB / 32GB`.
- 24–48 GB MoE → `VRAM 24GB · RAM 64GB` (hybrid, no SSD).
- 24–48 GB dense → `VRAM 48GB · RAM 64GB`.
- >48 GB MoE → `VRAM 8GB+ · RAM 64GB · NVMe stream`.
- >48 GB dense → `VRAM 80GB · RAM N×64GB`.
- Render as three compact chips (`VRAM`, `RAM`, `SSD`) with a title tooltip showing the file size; add a `stream` accent for NVMe cases. Use `file.modelCapability === 'moe'` or an `A<number>B` name match.

---

## 4. Implementation plan

### Step 1 — Plan
- [x] Write this document.

### Step 2 — Calculator engine + UI (`js/hardware-calculator.js`)
- [x] Pure functions: `quantWeightGB`, `kvSizeGB`, `calculate`, `estimateCard`; export on `window.HardwareCalc` (and `module.exports` when available for Node tests).
- [x] Presets, hardware presets, scenarios, KV profiles.
- [x] DOM controller: read inputs, log context slider, sync presets/quant/weight, GPU/RAM/SSD sync, render results and advice, debounce not needed (O(1)).
- [x] Small homepage UX helpers: search scroll-to-catalog, smooth anchor offset for sticky header.

### Step 3 — Homepage markup (`index.html`)
- [x] Replace header/banner/hero with new structure; preserve all JS hook IDs.
- [x] Add calculator section markup with accessible labels, outputs and live region.
- [x] Rebuild runtime cards, trending grid, Jynuu spotlight, catalog toolbar, footer.
- [x] Update title/description/OG copy to mention the MoE hardware calculator.
- [x] Add `css/home-redesign.css` and `js/hardware-calculator.js`; load CSS last.

### Step 4 — Styles (`css/home-redesign.css`)
- [x] Tokens, dark mode, typography, resets scoped to `body.home-v2`.
- [x] Banner, header, hero, fit card, calculator, runtime cards, trending, spotlight, catalog filters/cards, pagination, footer, floating buttons, loading screen.
- [x] Responsive breakpoints: 1120 px (hero/calculator stack), 960 px, 768 px (mobile header/nav, 1-col grids), 480 px (tight spacing).
- [x] `prefers-reduced-motion`, focus-visible rings, contrast check.

### Step 5 — Card estimator (`js/premium-app.js`)
- [x] Rewrite `generateHardwareRequirements` to call `HardwareCalc.estimateCard`.
- [x] Replace the 🔋 emoji in the "Run with GGUF Loader" button with a small inline SVG for visual consistency.
- [x] Keep file-switch handler and all filters untouched.

### Step 6 — Verification
- [x] `node --check` on changed JS; Python HTML parser check; no duplicate IDs.
- [x] Headless Chrome (CDP): console errors, calculator assertions (default, 8GB/32GB, CPU-only, unified, GPU-only failure, 1M KV, legacy KV, storage shortfall), card estimator unit checks via Node.
- [x] Screenshots: 1440 px light/dark, 390 px mobile, calculator results, catalog cards.
- [x] Run existing JS/Python tests that are runnable in this environment; note unrelated failures.
- [x] Update `.workbuddy-ai/memory/YYYY-MM-DD.md`.

### Step 7 — Deploy
- [x] Static site: deploy = commit + push to the GitHub Pages repo (or hand off the ready change set if credentials/remote are unavailable). No build step required.
- [x] Post-deploy smoke check: homepage 200, calculator assets 200, no console errors.

**Deployed:** commit `da06fef8` on `main`, live at https://local-ai-zone.github.io/ (Pages build finished 2026-12-23 08:01:44 UTC). Production smoke test: new title, 60 catalog cards, default calculator readout `FITS · SSD STREAMING` / VRAM 6.96 of 8 GB / RAM 51.2 of 64 GB / 191.7 GB streamed / KV 0.89 GB / ~5.2 tok/s, no console errors, no horizontal overflow.

---

## 5. Acceptance criteria

1. Homepage renders with the new design in light and dark themes at 1440 px and 390 px, with no horizontal overflow and no console errors.
2. Default calculator state (DeepSeek V4.1 Flash, 1M context, 8 GB VRAM, 64 GB RAM, PCIe 4 NVMe) shows:
   - KV cache ≈ **0.89 GB** at 1M tokens (890 B/token), not hundreds of GB.
   - VRAM used ≈ **7.0 / 8 GB**; RAM used ≈ **51.2 / 64 GB**; ~**191.7 GB** streamed from SSD.
   - Verdict "Runs with SSD streaming" and a positive, plausible decode estimate.
3. Switching placement to **CPU + RAM** keeps weights and KV in RAM (or RAM + SSD when RAM is too small) and ignores VRAM.
4. Setting **legacy MHA BF16** at 1M immediately shows ~524 GB KV, demonstrating why old assumptions were so pessimistic.
5. Setting 1M context with DeepSeek V4.1 does not materially change the memory requirement (0.89 GB), while a GQA model at 1M does — the difference is explicit.
6. A 100B+ MoE with 8 GB VRAM + 32/64 GB RAM returns a usable streaming plan with actionable upgrade advice; a dense model of the same size is flagged as impractical.
7. Model cards show MoE-aware VRAM/RAM/SSD hints instead of the old size-only thresholds, and changing the quant file updates them.
8. Existing catalog functionality still works: search, filters, sort, file selector, pagination, deep links, theme toggle, mobile menu, contact form.

---

## 6. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Old CSS (`premium-styles.css`, `theme-overrides.css`) has many `!important` rules | New stylesheet loads last and prefixes selectors with `body.home-v2`; use `!important` only where the old sheet does. |
| JS depends on existing DOM IDs/classes | Keep every hook listed in §2.3; verify via headless interaction tests. |
| Speed estimates overpromise | Conservative constants, ±40% label, method disclosure, measured reference table, "memory is the contract" copy. |
| 37 MB catalog JSON slows first paint | Calculator and hero render before data finishes; loading screen restyled; no extra data fetch for calculator. |
| Google Fonts blocked | System font fallbacks; no layout depends on webfont metrics. |
| Accessibility regressions | Semantic sections, labels for every input, `aria-live` results, focus-visible styles, keyboard-operable chips/buttons, reduced-motion support. |

---

## 7. Verification results (2026-12-23)

**Engine unit checks (Node, `require('./js/hardware-calculator.js')`)**

| Scenario (DeepSeek V4.1 Flash, 1M ctx, PCIe 4) | Verdict | VRAM | RAM | SSD streamed | KV | Speed |
|---|---|---|---|---|---|---|
| 8 GB + 32 GB | FITS · SSD STREAMING | 6.96 / 8 | 25.6 / 32 | 217.3 GB | 0.89 GB | ~3.9 tok/s |
| 8 GB + 64 GB (default) | FITS · SSD STREAMING | 6.96 / 8 | 51.2 / 64 | 191.7 GB | 0.89 GB | ~5.2 tok/s |
| RTX 3090 24 GB + 64 GB | FITS · SSD STREAMING | 21.7 / 24 | 51.2 / 64 | 177.0 GB | 0.89 GB | ~6.3 tok/s |
| CPU only + 128 GB | FITS · SSD STREAMING | — | 104 / 128 | 145.9 GB | 0.89 GB | ~9.6 tok/s |
| 128 GB unified | FITS · SSD STREAMING | — | 104 / 128 | 145.9 GB | 0.89 GB | ~10.3 tok/s |
| RTX PRO 6000 96 GB + 512 GB | FITS · RAM + VRAM | 93.6 / 96 | 156.3 / 512 | none | 0.89 GB | ~55 tok/s |
| Placement = GPU only | WON'T FIT IN VRAM (short 242.9 GB) | 249.9 / 8 | — | — | 0.89 GB | — |
| KV profile = MHA BF16 @ 1M | KV CACHE TOO BIG (524.3 GB) | 6.96 / 8 | 524.3 / 64 | — | 524.3 GB | — |
| Free SSD = 50 GB | NEEDS DISK SPACE (199 GB short) | 6.96 / 8 | 51.2 / 64 | 191.7 GB | 0.89 GB | — |

**UI / interaction checks (headless Chrome via CDP, cache disabled)**

- Default state renders the expected KPIs; all six scenario chips, all seven model presets, context chips + log slider, quant change, GPU presets, KV profiles, custom bytes, placement switches and SSD free-space check recalculate correctly and keep inputs in sync.
- Catalog: file selector swaps the `.hw-spec` chips (e.g. Qwen3.8 27b BF16 113.4 GB → `VRAM 80GB / RAM 128GB / SSD fits`; IQ1_S 5.32 GB → `VRAM 8GB / RAM 16GB / SSD fits`); search filters and auto-scrolls to `#catalog`; pagination, clear-filters, theme toggle, deep link (`#model=qwen3-8-27b&quant=IQ1_S`), contact panel open/close and mobile menu toggle all work.
- Console: no errors or exceptions on load or during interactions.
- Responsive: no horizontal overflow at 390, 768, 1024, 1280, 1440, 1920 px. Two issues found and fixed during verification: (1) the `.hw-results::before` glow became anchored to the viewport once `.hw-results` switched from `sticky` to `static` on small screens, widening the mobile layout to 510 px — now `position: relative` on mobile; (2) the promo banner text inherited the light-theme ink on its dark background — colors are now forced. Smooth-scroll offsets now compensate for the collapsing banner so anchors land 20 px below the sticky header.
- Light/dark contrast audit of always-dark surfaces (hero, results console, footer, featured cards, browser frame, banner) found no text below 3:1 contrast.

**Existing tests**

- `node --test tests/slug-parity.test.js tests/shard-parts.test.js tests/shard-urls.test.js` → 8/8 pass.
- `python scripts/check-dispatch-coverage.py` → 0 failed, 2 pre-existing warnings (unrelated blog dispatches).
- `python tests/run_all.py` → fails in this environment at import time (`ModuleNotFoundError: huggingface_hub`), unrelated to this change set.

### 7.1 Follow-up fix — "shaky" calculator / menu options (2026-12-23)

Reported after deploy: the calculator container and its preset chips visibly shook while scrolling/using the section.

- **Root cause:** the promo strip sits in normal flow at the top of the page, but the legacy scroll handler toggles `.gguf-banner.hidden` on every scroll-direction change. Collapsing the strip (max-height → 0) shifted the whole page by its 43.6 px height; scroll anchoring then nudged `scrollY`, which flipped the scroll direction and toggled the strip again — a feedback loop measured at **28 banner flips in ~4 s** of small scroll movements, with the calculator's document position jumping between -1922 and -1907 px. Legacy `html { scroll-behavior: smooth }` animated every anchoring adjustment, turning the loop into a visible wobble.
- **Fixes:**
  - `css/home-redesign.css`: `.gguf-banner.hidden` is now a visual no-op on the homepage (the strip scrolls out of view on its own); `html { scroll-behavior: auto !important }` so anchoring adjustments are instant (all programmatic scrolls already pass `behavior: 'smooth'`).
  - `css/home-redesign.css`: `.hw-note` reserves two lines (`min-height: calc(3em + 24px)`), so switching presets no longer resizes the Model/Context panels and shifts content below (previously an 18 px jump on DeepSeek V4 Flash).
  - `js/hardware-calculator.js`: `scrollToTarget` no longer subtracts the (now non-collapsing) banner height; anchor and search scrolls land consistently at 89 px under the 69 px header.
  - `js/hardware-calculator.js`: `#hw-kv-size` output now updates on every recalculation (it was static HTML and showed 0.89 GB after switching to DeepSeek V4 Flash, which should read 3.46 GB).
- **Re-verification:** wheel-scroll sampling now shows `shellDocTopRange: 0` (calculator document position constant through scroll), page height constant across all presets, mobile menu opens in a single state change and stays still, anchors/search land at 89 px, KV output tracks preset/context (0.89 / 3.46 / 0.05 / 0.12 GB), calculator regression values unchanged, no console errors.

### 7.2 Follow-up fix — native `<select>` popups growing across the viewport (2026-12-23)

Reported after the shake fix: after using the calculator for a while, opening a dropdown (screenshot: Quantization) made the browser-drawn option list expand far to the right, past the window edge.

- **Cause:** the calculator used native `<select>` popups. Those are drawn by the browser/OS and ignore page CSS; on the reporter's Chrome/Windows setup the popup was laid out wider than the viewport (and its list ignored the dark theme).
- **Fix:** `js/hardware-calculator.js` now enhances the seven calculator selects (`#hw-model-preset`, `#hw-quant`, `#hw-kv-profile`, `#hw-placement`, `#hw-gpu`, `#hw-ram`, `#hw-ssd`) into an in-page listbox (`enhanceSelect`):
  - The real `<select>` stays in the DOM (hidden, `tabindex="-1"`) as the value source, so every existing `change` listener and preset/scenario sync keeps working; `recalc()` calls `syncEnhancedSelects()` so programmatic value changes update the trigger labels.
  - The popup is `position: absolute; left: 0; right: 0` under the trigger — always exactly the field width, never wider than the viewport, `max-height: 280px` with internal scrolling, flips above the field when there is no room below, closes on outside click / scroll / resize / Escape, and supports Arrow keys, Enter/Space, Home/End and type-ahead.
  - `css/home-redesign.css` adds `.hsel` styles matching the existing field look in both themes (previously the native list was white in dark mode).
- **Re-verification:** popup width equals trigger width at 1440 px (321 px) and 390 px (300 px, right edge 345 < 390); picking an option updates the select value, weight, speed and focus; preset chips, scenarios, custom KV bytes and custom VRAM all sync the labels; keyboard open/navigate/select/Escape work; light and dark screenshots verified; calculator and catalog regressions pass, no console errors, no horizontal overflow, scroll stability unchanged (`shellDocTopRange: 0`).

### 7.3 Simplification — model + format → plain yes/no (2026-12-23)

Feedback: the calculator was too complex for visitors who don't know MoE / dense / KV cache; picking a model name and a quantization format should be enough to get a clear "can I run it or not".

- **Markup (`index.html`)** — the always-visible form is now one simple panel (`01 Pick a model, a format and your PC`) with four selects:
  - `#hw-simple-model` — model name (6 curated presets first, then the top 240 catalog models by likes, plus "Custom model").
  - `#hw-simple-quant` — format + size in GB (for catalog models: the real GGUF files of that model, de-duplicated and largest-first; for presets: the quant table with computed sizes).
  - `#hw-simple-vram` — No dedicated GPU / Unified memory / 4–96 GB; `#hw-simple-ram` — 8–1024 GB.
  - A one-sentence plain description (`#hw-simple-note`, e.g. "…is a mixture-of-experts model: 30B parameters in total, but only about 3B are used for each word…") and the existing "Typical PCs" scenario chips.
  - Everything technical (parameters, weight size, context & KV profile, placement, bandwidths, SSD speed/free space, advanced model preset) moved into a collapsed `<details class="hw-advanced">` that keeps **all existing IDs** so the engine and advanced controls work unchanged. The old preset-chip row was removed.
- **Engine (`js/hardware-calculator.js`)** — new pure, exported helpers let the simple picker work from names alone:
  - `resolveQuantFormat(file)` recovers the real format from filenames when `quantFormat` is "Unknown" (UD-Q4_K_XL, IQ4_NL, MXFP4_MOE, UD-TQ1_0, Q2_K_L, …), falling back to `GGUF`.
  - `inferModelInfo(model, quant, fileSize)` reads total/active params from the name (`Qwen4 35b A3b` → 35B / 3B, `Gemma 4 26b A4b` → 26B / 4B) and estimates total from the file size + bits-per-weight when the name has none; `modelCapability === 'moe'` or an `A?B` token marks MoE.
  - `inferKvProfile(name)` maps DeepSeek V4.1 → `csa2-fp4`, DeepSeek V4 → `mla-v4-fp8`, DeepSeek R1/V3 → `mla-fp8`, Qwen4 A3B → `linear`, others → `gqa-fp8` (catalog default context 16K, editable in Advanced).
  - `quantBpw(quant)` gives approximate bits/weight for catalog-only formats; unknown formats are registered into `QUANTS` on the fly so later param edits stay consistent.
  - Engine wording fixes for zero-GPU setups (verdict, detail and advice no longer say "0 GB GPU" / "GPU memory bandwidth" when `vram = 0`).
- **Plain verdict** — `plainVerdict(result)` replaces the technical headline in `#hw-verdict`:
  - Badge `YES` / `YES, BUT SLOW` / `NO`, a plain headline ("Yes — it will run on your PC", "Yes — it runs comfortably on your GPU", "Yes, but it will be painfully slow", "No — not enough free disk space", "No — the context length is too long for your RAM"…), one plain sentence with an estimated speed band in words, and the original engine detail as a smaller muted line underneath. KPI cards, placement bar, speed, "What to change" and "How this is calculated" stay as the supporting detail.
- **Catalog reuse** — `js/premium-app.js` dispatches `gguf:models-ready` after grouping `gguf_models.json`, and the calculator listens for it (`loadCatalogModels()`); no second JSON download. Model names are HTML-escaped in options and the verdict.
- **Styles (`css/home-redesign.css`)** — `.hw-simple-panel` (accent wash, numbered 1/2/3 labels, 44 px triggers, summary note with reserved height), `.hw-advanced` `<details>` (plus/minus marker, stacked panels), `.verdict-plain` / `.verdict-detail`, mobile single-column grid at ≤768 px.
- **Verification** — initial state renders 247 model options, default verdict "Yes — it will run on your PC · ~5.2 tok/s"; switching between presets and catalog models (Qwen3-Coder 30B A3B, Qwen3.5 9B, Gemma 7b, DeepSeek V4.1 Flash 1214, Qwen3 235B A22B), formats, VRAM/RAM and scenarios keeps the simple picker, advanced controls and verdict in sync; edge cases (storage shortfall, dense streaming, CPU-only, unified, context overflow) produce plain verdicts; dropdowns (11 in-page listboxes) stay field-width at 1440 and 390 px; light/dark/mobile screenshots clean; `t-shake`/`wheel-shake` show zero layout jumps (`shellDocTopRange: 0`, inputs height constant across presets); context slider height constant; catalog, search, pagination and theme toggle unchanged; node tests 8/8, dispatch coverage 0 failed; no console errors.

### 7.4 Card accuracy — MoE vs dense minimums + input/output capability (2026-12-23)

Reported after deploy: model-card "Min. Hardware" chips used the same criteria for dense and MoE models (e.g. Qwen Image 2.1 Turbo Quantized showed `VRAM 8GB | RAM 16GB | SSD fits`), and the single Capability badge said "Vision" for image generators / multimodality (the catalog stores one coarse `modelCapability` tag per model: image generators are tagged `vision`, TTS can be `code`, MoE is architecture rather than a modality).

- **Engine (`js/hardware-calculator.js`)**
  - `estimateCard(fileSizeBytes, options)` now runs the real `calculate()` placement engine at a 16K default context (360 GB/s GPU, 90 GB/s RAM, PCIe 4 SSD) instead of a size-only `weightGB + 2` heuristic, and judges the two architectures differently:
    - **MoE** — only active experts are read per token, so the minimum is 8 GB VRAM + the smallest RAM tier (16–64 GB) that keeps every weight in memory without SSD streaming (`tier: 'hybrid'`); larger builds get 8 GB VRAM + 64 GB RAM + NVMe streaming (`tier: 'stream'`, `stream: true`).
    - **Dense** — every weight is read per token, so the minimum is the smallest GPU tier (8, 12, 16, 24, 32, 48, 80, 96 GB) that holds weights + KV cache fully in VRAM (`tier: 'vram'`); beyond 96 GB it falls back to 80 GB VRAM + the smallest RAM tier with no streaming (`hybrid`), then to streaming.
    - Returns `{ vram, ram, stream, tier, weightGB, isMoE, kvGB, context, kvProfile }`; `CARD_CONTEXT` / `CARD_VRAM_TIERS` are exported.
  - `inferModelInfo()` MoE detection widened to DeepSeek V2/V3/R1/V4/V4.1 families and "mixture of experts", while excluding dense distills / small finetunes (`Deepseek R1 Distill Qwen 7b`, `Deepseek V4 Pro Qwen3.5 9b` stay dense).
  - `classifyModalities(model)` derives **input → output** modalities and a task label from the model name (with the catalog tag as fallback) in priority order: embeddings/rerankers → text encoders/VAE → image generation/editing → video generation → OCR → speech-to-text → omni/multimodal chat (incl. Gemma 3n) → TTS/music → audio understanding → vision-language → coding → reasoning → text chat. Examples: `Qwen Image 2.1 Turbo` → Text → Image (Text-to-image); `Wan2.2 I2v A14b` → Text + Image → Video (Image-to-video); `Whisper` → Audio → Text (Speech-to-text); `Vieneu Tts` → Text → Audio (Text-to-speech); `Qwen3 Omni 30B A3B` → Text + Image + Audio → Text (Multimodal chat); `Qwen3 Vl 8B` → Text + Image → Text (Image understanding); `Bge Reranker` → Text → Score (Reranker).
  - `analyzeModel(model, file)` bundles architecture/params, quant format, inferred KV profile and modality I/O for cards and pages; `MODALITY_LABELS`, `classifyModalities`, `analyzeModel` exported.
- **Catalog cards (`js/premium-app.js`, `css/home-redesign.css`)**
  - `generateHardwareRequirements(model, file)` calls `HardwareCalc.analyzeModel()` + `estimateCard()` and renders four chips: `Arch` (`MoE · 3B active` or `Dense · 7.3B`), `VRAM`, `RAM`, `SSD` (`fits` or `NVMe stream`); chip titles explain the architecture rule and the plan. Changing the file/quantization selector re-renders the chips for that file (e.g. Qwen3 Coder 30B A3B: BF16 126 GB → `8GB+ / 64GB / NVMe stream`; Q4_K_M 17.7 GB → `8GB / 16GB / fits`).
  - `formatCapability(model)` renders `In <modalities> → Out <modalities>` chips plus the task label (e.g. `In Text → Out Image` · Text-to-image) instead of the single coarse tag; the Capability metadata row spans both card columns. New styles: `.hw-arch`, `.capability-io`, `.io-chip.io-in/io-out`, `.io-arrow`, `.capability-task` (light/dark).
  - Capability filter (`#capability-filter`) now matches modality/architecture via `matchesCapabilityFilter(model, selected)`: `vision` = image/video in or out, `audio` = audio in or out, `embedding` = embeddings/rerankers, `code` = coding task, `moe` = MoE architecture, `text` = text in → text out. Option labels updated (`Text → Text`, `Image / Vision`, `Embeddings / Reranker`, `Audio (speech, music)`); active-filter chip shows the friendly label.
- **Pre-rendered model pages (`scripts/generate-minimal-pages.js`)** — the daily generator now requires `js/hardware-calculator.js` and uses the same `analyzeModel()` / `estimateCard()` / `classifyModalities()` for the detail-page Capability row (`In … → Out …` + task label) and System Requirements grid (Architecture, VRAM, RAM, SSD, CPU); all 5,000 pages regenerated.
- **Verification** — Node sanity checks over the 17,356 grouped models: task distribution `chat 13453, coding 1333, vision 1334, reasoning 445, image-gen 228, tts 147, video-gen 83, embedding 74, omni 62, audio 42, ocr 38, rerank 36, image-edit 34, asr 24, music 15, text-encoder 8`; card grid renders `Qwen Image 2.1 Turbo Quantized` as `Dense · 7.3B | VRAM 12GB | RAM 16GB | SSD fits` + `In Text → Out Image` (was `Vision`, 8GB/16GB); file-selector change updates chips; capability filters return `text 15206, moe 1544, vision 1818, audio 290, code 1333, embedding 110, all 17356`; light/dark/mobile screenshots clean, no console errors; regenerated detail page shows the new capability and requirement rows; node tests 8/8, dispatch coverage 0 failed.
