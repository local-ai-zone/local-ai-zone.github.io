/**
 * Local AI Zone — Hardware Fit Calculator
 *
 * MoE-aware memory planning across VRAM, system RAM and NVMe SSD streaming,
 * with modern KV-cache profiles (DeepSeek V4.1 CSA2 + FP4 ≈ 890 B/token).
 *
 * Pure calculation functions are exported on window.HardwareCalc (and
 * module.exports in Node) so the catalog card estimator and tests can reuse
 * the same model. No dependencies, no network requests, O(1) per update.
 */
(function (global) {
    'use strict';

    const GB = 1e9;
    const GIB = 1024 * 1024 * 1024;

    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
    const num = (value, fallback = 0) => {
        const parsed = parseFloat(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    };

    // Average bits per weight for common GGUF quantisations (includes
    // per-block scales/metadata at a practical average).
    const QUANTS = {
        'IQ1_S': { label: 'IQ1_S — 1.75 bpw', bpw: 1.75 },
        'IQ1_M': { label: 'IQ1_M — 2.0 bpw', bpw: 2.0 },
        'UD-IQ2_XXS': { label: 'UD-IQ2_XXS — 2.06 bpw', bpw: 2.06 },
        'IQ2_XS': { label: 'IQ2_XS — 2.31 bpw', bpw: 2.31 },
        'IQ2_S': { label: 'IQ2_S — 2.5 bpw', bpw: 2.5 },
        'IQ3_XXS': { label: 'IQ3_XXS — 3.06 bpw', bpw: 3.06 },
        'IQ3_S': { label: 'IQ3_S — 3.44 bpw', bpw: 3.44 },
        'Q3_K_M': { label: 'Q3_K_M — 3.91 bpw', bpw: 3.91 },
        'UD-IQ4_XS': { label: 'UD-IQ4_XS — 4.25 bpw', bpw: 4.25 },
        'Q4_0': { label: 'Q4_0 — 4.5 bpw', bpw: 4.5 },
        'Q4_K_M': { label: 'Q4_K_M — 4.8 bpw', bpw: 4.8 },
        'UD-Q4_K_XL': { label: 'UD-Q4_K_XL — 4.85 bpw', bpw: 4.85 },
        'Q5_K_M': { label: 'Q5_K_M — 5.67 bpw', bpw: 5.67 },
        'Q6_K': { label: 'Q6_K — 6.56 bpw', bpw: 6.56 },
        'FP8': { label: 'FP8 — 8.0 bpw', bpw: 8.0 },
        'Q8_0': { label: 'Q8_0 — 8.5 bpw', bpw: 8.5 },
        'BF16': { label: 'BF16 — 16.0 bpw', bpw: 16.0 }
    };

    // Per-token KV-cache profiles. These are the heart of the "KV is now
    // cheap" correction: 890 B/token means ~0.89 GB for 1M tokens, while
    // legacy BF16 MHA still needs ~524 GB for the same context.
    const KV_PROFILES = {
        'csa2-fp4': {
            label: 'DeepSeek V4.1 — CSA2 + FP4 (890 B/token)',
            bytesPerToken: 890,
            note: 'DeepSeek V4.1 Flash: CED projected cache + CSA2 cross-layer reuse + FP4 (E2M1) KV + SWA bounded replay. 890 B/token → 0.89 GB at 1M tokens.'
        },
        'mla-v4-fp8': {
            label: 'DeepSeek V4 — sparse MLA + FP8 (3,456 B/token)',
            bytesPerToken: 3456,
            note: 'DeepSeek V4 Flash/Pro sparse MLA cache: 3,456 B/token → 3.46 GB at 1M tokens (4× V4.1).'
        },
        'mla-fp8': {
            label: 'MLA + FP8 — 61 layers, 576 latent (35 KB/token)',
            bytesPerToken: 35136,
            note: 'Classic MLA (DeepSeek V3/R1 style): 61 layers × (512 + 64) latent × 1 byte = 35,136 B/token → 35.1 GB at 1M.'
        },
        'gqa-fp8': {
            label: 'GQA + FP8 — 48 layers, 8 KV heads (98 KB/token)',
            bytesPerToken: 98304,
            note: 'Standard 48-layer GQA with 8 KV heads × 128 dim, FP8 KV: 48 × 8 × 128 × 2 × 1 B = 98,304 B/token → 98.3 GB at 1M.'
        },
        'gqa-bf16': {
            label: 'GQA + BF16 — 48 layers, 8 KV heads (197 KB/token)',
            bytesPerToken: 196608,
            note: 'Legacy BF16 GQA (2024–25 default): 196,608 B/token → 196.6 GB at 1M. Most old "1M needs hundreds of GB" claims assume this or MHA.'
        },
        'mha-bf16': {
            label: 'MHA + BF16 — 32 layers, 32 heads (524 KB/token)',
            bytesPerToken: 524288,
            note: 'Legacy BF16 multi-head attention: 524,288 B/token → 524.3 GB at 1M. This is the assumption the new KV compression work replaced.'
        },
        'linear': {
            label: 'Linear / hybrid attention — constant state (~0.05 GB)',
            bytesPerToken: 0,
            fixedGB: 0.05,
            note: 'Gated DeltaNet / linear-attention hybrids keep a fixed-size recurrent state, so cache memory does not grow with context.'
        },
        'custom': {
            label: 'Custom — enter bytes per token',
            bytesPerToken: null,
            note: 'Enter a measured bytes/token figure from your runtime or model config.'
        }
    };

    // Model presets. `weightGB` uses real-world GGUF build sizes where they
    // are known (e.g. DeepSeek V4.1 Flash 1214 UD-IQ2_XXS ≈ 249 GB).
    const MODEL_PRESETS = {
        'deepseek-v4.1-flash': {
            name: 'DeepSeek V4.1 Flash',
            label: 'DeepSeek V4.1 Flash — 748B / 16B active',
            total: 748,
            active: 16,
            quant: 'UD-IQ2_XXS',
            weightGB: 249,
            kvProfile: 'csa2-fp4',
            kvBytes: 890,
            context: 1000000
        },
        'deepseek-v4-flash': {
            name: 'DeepSeek V4 Flash',
            label: 'DeepSeek V4 Flash — 284B / 13B active',
            total: 284,
            active: 13,
            quant: 'Q4_K_M',
            weightGB: 160,
            kvProfile: 'mla-v4-fp8',
            kvBytes: 3456,
            context: 1000000
        },
        'qwen4-35b-a3b': {
            name: 'Qwen4 35B A3B',
            label: 'Qwen4 35B A3B — 56B stored / 3B active',
            total: 56,
            active: 3,
            quant: 'UD-IQ4_XS',
            weightGB: 32,
            kvProfile: 'linear',
            kvBytes: 0,
            context: 262144
        },
        'qwen3-coder-30b-a3b': {
            name: 'Qwen3-Coder 30B A3B',
            label: 'Qwen3-Coder 30B A3B — 30B / 3B active',
            total: 30,
            active: 3,
            quant: 'Q4_K_M',
            weightGB: 18.6,
            kvProfile: 'gqa-fp8',
            kvBytes: 98304,
            context: 262144
        },
        'moe-235b-a22b': {
            name: 'Qwen3 235B A22B',
            label: 'Qwen3 235B A22B (MoE) — 235B / 22B active',
            total: 235,
            active: 22,
            quant: 'Q4_K_M',
            weightGB: 142,
            kvProfile: 'gqa-fp8',
            kvBytes: 98304,
            context: 131072
        },
        'moe-100b-a10b': {
            name: 'Generic 100B A10B',
            label: 'Generic 100B A10B (MoE) — 100B / 10B active',
            total: 100,
            active: 10,
            quant: 'Q4_K_M',
            weightGB: 60.6,
            kvProfile: 'gqa-fp8',
            kvBytes: 98304,
            context: 131072
        },
        'custom': {
            name: 'Custom model',
            label: 'Custom model — edit the fields',
            custom: true
        }
    };

    const GPU_PRESETS = {
        'none': { label: 'No discrete GPU', vram: 0, bw: 0 },
        'gtx-1660': { label: 'GTX 1660 6GB', vram: 6, bw: 192 },
        'rtx-3060': { label: 'RTX 3060 12GB', vram: 12, bw: 360 },
        'rtx-4060ti': { label: 'RTX 4060 Ti 16GB', vram: 16, bw: 288 },
        'rtx-3090': { label: 'RTX 3090 24GB', vram: 24, bw: 936 },
        'rtx-4090': { label: 'RTX 4090 24GB', vram: 24, bw: 1008 },
        'rtx-5090': { label: 'RTX 5090 32GB', vram: 32, bw: 1792 },
        'rtx-pro-6000': { label: 'RTX PRO 6000 96GB', vram: 96, bw: 1792 },
        'a100': { label: 'A100 80GB', vram: 80, bw: 2039 },
        'h100': { label: 'H100 80GB', vram: 80, bw: 3350 },
        'custom': { label: 'Custom GPU — edit VRAM and bandwidth' }
    };

    const RAM_OPTIONS = [8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024];
    const NICE_RAM = [8, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024];

    const SSD_PRESETS = {
        'sata': { label: 'SATA SSD — 0.55 GB/s', read: 0.55 },
        'pcie3': { label: 'NVMe PCIe 3.0 — 3.5 GB/s', read: 3.5 },
        'pcie4': { label: 'NVMe PCIe 4.0 — 7 GB/s', read: 7 },
        'pcie5': { label: 'NVMe PCIe 5.0 — 14 GB/s', read: 14 }
    };

    // Quick hardware scenarios. `placement` deliberately changes with the
    // scenario so "CPU only" and "Unified" behave the way the label says.
    const SCENARIOS = {
        'budget': {
            label: '8 GB GPU + 32 GB RAM',
            placement: 'auto', gpu: 'custom', vram: 8, gpuBw: 360,
            ram: 32, ramBw: 90, ssd: 'pcie4', ssdFree: 1000
        },
        'mainstream': {
            label: '8 GB GPU + 64 GB RAM',
            placement: 'auto', gpu: 'custom', vram: 8, gpuBw: 360,
            ram: 64, ramBw: 90, ssd: 'pcie4', ssdFree: 1000
        },
        'enthusiast': {
            label: '24 GB GPU + 64 GB RAM',
            placement: 'auto', gpu: 'rtx-3090', vram: 24, gpuBw: 936,
            ram: 64, ramBw: 90, ssd: 'pcie4', ssdFree: 1000
        },
        'cpu': {
            label: 'No GPU + 128 GB RAM',
            placement: 'cpu', gpu: 'none', vram: 0, gpuBw: 0,
            ram: 128, ramBw: 90, ssd: 'pcie4', ssdFree: 1000
        },
        'unified': {
            label: '128 GB unified memory',
            placement: 'unified', gpu: 'none', vram: 0, gpuBw: 0,
            ram: 128, ramBw: 256, ssd: 'pcie4', ssdFree: 1000
        },
        'server': {
            label: 'Server 512 GB RAM',
            placement: 'auto', gpu: 'rtx-pro-6000', vram: 96, gpuBw: 1792,
            ram: 512, ramBw: 400, ssd: 'pcie5', ssdFree: 2000
        }
    };

    const LEGACY_MHA_BYTES_PER_TOKEN = 524288;

    /* ---------------------------------------------------------------------
     * Pure calculation helpers
     * ------------------------------------------------------------------- */

    function quantWeightGB(totalParamsB, bpw) {
        const total = Math.max(0, num(totalParamsB, 0));
        const bits = Math.max(0, num(bpw, 0));
        // 1.01 adds ~1% for GGUF metadata / tokenizer / alignment.
        return (total * bits / 8) * 1.01;
    }

    function kvSizeGB(profileId, bytesPerToken, context) {
        const profile = KV_PROFILES[profileId] || KV_PROFILES['csa2-fp4'];
        if (profile.fixedGB != null) return profile.fixedGB;
        const bytes = Math.max(0, num(bytesPerToken, profile.bytesPerToken || 0));
        const ctx = Math.max(1, num(context, 0));
        return (bytes * ctx) / GB;
    }

    function nextNiceRam(requiredGB) {
        const need = Math.max(8, Math.ceil(requiredGB));
        for (const option of NICE_RAM) {
            if (option >= need) return option;
        }
        return Math.ceil(need / 128) * 128;
    }

    /**
     * Plan a model run across VRAM, system RAM and NVMe.
     *
     * @param {Object} raw
     * @returns {Object} full result used by the UI and tests
     */
    function calculate(raw) {
        const input = raw || {};
        const totalParams = Math.max(0, num(input.totalParams, 0));
        const activeParams = clamp(num(input.activeParams, totalParams), 0, totalParams || 0);
        const weightGB = Math.max(0, num(input.weightGB, 0));
        const context = Math.max(1, num(input.context, 0));
        const placement = ['auto', 'gpu', 'cpu', 'unified'].includes(input.placement)
            ? input.placement : 'auto';

        const vram = Math.max(0, num(input.vram, 0));
        const gpuBW = Math.max(0, num(input.gpuBW, 0));
        const ram = Math.max(0, num(input.ram, 0));
        const ramBW = Math.max(0, num(input.ramBW, 0));
        const ssdRead = Math.max(0, num(input.ssdRead, 0));
        const freeSSD = Math.max(0, num(input.freeSSD, 0));

        const kvProfileId = KV_PROFILES[input.kvProfile] ? input.kvProfile : 'csa2-fp4';
        const kvProfile = KV_PROFILES[kvProfileId];
        const kvBytesPerToken = Math.max(0, num(input.kvBytes, kvProfile.bytesPerToken || 0));
        const kvGB = kvProfile.fixedGB != null
            ? kvProfile.fixedGB
            : (kvBytesPerToken * context) / GB;

        const isMoE = totalParams > 0 && activeParams < totalParams * 0.9;
        const activeWeightGB = totalParams > 0 ? weightGB * (activeParams / totalParams) : 0;

        const vramReserve = vram > 0 ? clamp(vram * 0.08, 0.6, 2.0) + 0.4 : 0;
        const usableVRAM = Math.max(0, vram - vramReserve);

        let osReserve = ram > 0 ? clamp(ram * 0.20, 2.5, 24) : 0;
        if (placement === 'unified') {
            osReserve = ram > 0 ? clamp(ram * 0.20, 3, 24) : 0;
        }
        const usableRAM = Math.max(0, ram - osReserve);

        let vramW = 0;
        let ramW = 0;
        let ssdW = 0;
        let kvTier = 'none';
        let kvOverflow = 0;
        let vramShortfall = 0;
        let feasible = true;
        let reason = '';

        if (weightGB <= 0) {
            feasible = false;
            reason = 'Enter a model weight size or parameters + quantization.';
        } else if (placement === 'gpu') {
            if (vram <= 0) {
                feasible = false;
                reason = 'GPU-only placement needs a GPU with VRAM.';
                vramW = weightGB;
                kvTier = 'vram';
            } else if (weightGB + kvGB > usableVRAM + 1e-9) {
                feasible = false;
                vramShortfall = weightGB + kvGB - usableVRAM;
                vramW = weightGB;
                kvTier = 'vram';
            } else {
                vramW = weightGB;
                kvTier = 'vram';
            }
        } else if (placement === 'unified') {
            if (kvGB > usableRAM + 1e-9) {
                feasible = false;
                kvOverflow = kvGB - usableRAM;
                kvTier = 'ram';
                ramW = 0;
                ssdW = weightGB;
            } else {
                kvTier = 'ram';
                ramW = Math.min(weightGB, Math.max(0, usableRAM - kvGB));
                ssdW = Math.max(0, weightGB - ramW);
            }
        } else if (placement === 'cpu') {
            if (kvGB > usableRAM + 1e-9) {
                feasible = false;
                kvOverflow = kvGB - usableRAM;
                kvTier = 'ram';
                ramW = Math.min(weightGB, usableRAM);
                ssdW = Math.max(0, weightGB - ramW);
            } else {
                kvTier = 'ram';
                ramW = Math.min(weightGB, Math.max(0, usableRAM - kvGB));
                ssdW = Math.max(0, weightGB - ramW);
            }
            vramW = 0;
        } else {
            // auto: KV first (VRAM when it comfortably fits), then weights into
            // VRAM, then RAM, then the remainder streams from SSD.
            if (vram > 0 && kvGB <= usableVRAM * 0.6 + 1e-9) {
                kvTier = 'vram';
            } else if (kvGB <= usableRAM + 1e-9) {
                kvTier = 'ram';
            } else {
                feasible = false;
                kvOverflow = kvGB - usableRAM;
                kvTier = 'ram';
            }
            const remVram = Math.max(0, usableVRAM - (kvTier === 'vram' ? kvGB : 0));
            vramW = vram > 0 ? Math.min(weightGB, remVram) : 0;
            const remW = Math.max(0, weightGB - vramW);
            const remRam = Math.max(0, usableRAM - (kvTier === 'ram' ? kvGB : 0));
            ramW = Math.min(remW, remRam);
            ssdW = Math.max(0, remW - ramW);
        }

        // The GGUF file itself must exist on the SSD even when it fits in RAM.
        const storageShortfall = Math.max(0, weightGB - freeSSD);
        const storageFeasible = storageShortfall <= 1e-9;

        const usedVRAM = vramW + (kvTier === 'vram' ? kvGB : 0);
        const usedRAM = ramW + (kvTier === 'ram' ? kvGB : 0) + osReserve;

        // ---- Decode estimate -------------------------------------------------
        let decodeTokS = 0;
        let ssdActiveGB = 0;
        let ramActiveGB = 0;
        let vramActiveGB = 0;
        let bottleneck = '—';
        let canEstimateSpeed = feasible && storageFeasible && weightGB > 0;

        if (canEstimateSpeed) {
            const ssdFrac = weightGB > 0 ? ssdW / weightGB : 0;
            if (ssdW > 0.01) {
                // MoE routing is skewed: hot experts stay resident, so the
                // SSD only serves the cold tail. Dense models re-read
                // everything each token, so they use the linear fraction.
                ssdActiveGB = isMoE
                    ? activeWeightGB * Math.pow(ssdFrac, 2.5)
                    : activeWeightGB * ssdFrac;
            }
            const residentActive = Math.max(0, activeWeightGB - ssdActiveGB);
            const residentW = vramW + ramW;
            vramActiveGB = residentW > 0 ? residentActive * (vramW / residentW) : 0;
            ramActiveGB = residentW > 0 ? residentActive * (ramW / residentW) : 0;

            const ssdEff = Math.min(ssdRead * 0.55, 5.0);
            const tv = vramActiveGB > 0 ? (gpuBW > 0 ? vramActiveGB / gpuBW : Infinity) : 0;
            const tr = ramActiveGB > 0 ? (ramBW > 0 ? ramActiveGB / ramBW : Infinity) : 0;
            const ts = ssdActiveGB > 0 ? (ssdEff > 0 ? ssdActiveGB / ssdEff : Infinity) : 0;
            const seconds = tv + tr + ts;

            if (seconds > 0 && Number.isFinite(seconds)) {
                const streaming = ssdW > 0.01;
                let specMult = 1.0;
                let efficiency = 0.5;
                if (isMoE) {
                    specMult = streaming ? 6.0 : 1.5;
                    efficiency = streaming ? 0.65 : 0.35;
                }
                decodeTokS = (1 / seconds) * specMult * efficiency;
                if (ts >= tv && ts >= tr) bottleneck = 'NVMe random reads';
                else if (tr >= tv) bottleneck = 'DDR memory bandwidth';
                else bottleneck = 'GPU memory bandwidth';
            }
        }

        // ---- Verdict + advice ------------------------------------------------
        let status = 'good';
        let badge = 'FITS';
        let title = '';
        let detail = '';
        const streaming = ssdW > 0.01;

        if (weightGB <= 0) {
            status = 'bad';
            badge = 'ADD A MODEL';
            title = 'Enter model details';
            detail = 'Pick a preset or enter total parameters, active parameters and a quantization.';
        } else if (!storageFeasible) {
            status = 'bad';
            badge = 'NEEDS DISK SPACE';
            title = 'Not enough free SSD space';
            detail = `The GGUF file needs ${fmtGB(weightGB)} GB on disk; free ${fmtGB(storageShortfall)} GB more space.`;
        } else if (vramShortfall > 0 || (placement === 'gpu' && vram <= 0)) {
            status = 'bad';
            badge = 'WON\u2019T FIT IN VRAM';
            title = placement === 'gpu' && vram <= 0
                ? 'GPU-only placement needs a GPU'
                : `Short by ${fmtGB(vramShortfall)} GB of VRAM`;
            detail = placement === 'gpu' && vram <= 0
                ? 'Pick a GPU or switch Placement to Auto / CPU + RAM to use system memory.'
                : `GPU-only needs ${fmtGB(weightGB + kvGB)} GB for weights + KV cache; ${vram} GB leaves ${fmtGB(usableVRAM)} GB after ${fmtGB(vramReserve)} GB reserve. Switch Placement to Auto to spill into RAM + NVMe.`;
        } else if (kvOverflow > 0) {
            status = 'bad';
            badge = 'KV CACHE TOO BIG';
            title = `KV cache alone exceeds RAM by ${fmtGB(kvOverflow)} GB`;
            detail = `${fmtGB(kvGB)} GB of KV cache at ${formatContext(context)} tokens does not fit in ${fmtGB(usableRAM)} GB of usable RAM. Reduce context, choose a more efficient KV profile, or add RAM.`;
        } else if (streaming) {
            if (isMoE) {
                status = 'good';
                badge = 'FITS \u00b7 SSD STREAMING';
                title = 'Runs with SSD streaming';
                const where = [];
                if (vramW > 0.01) where.push(`VRAM holds ${fmtGB(vramW)} GB`);
                if (ramW > 0.01) where.push(`RAM holds ${fmtGB(ramW)} GB`);
                const lead = where.length
                    ? `${where.join(', ')}, and the KV cache`
                    : 'The KV cache';
                detail = `${fmtGB(ssdW)} GB of weights stay on NVMe and stream in as experts are routed. ${lead} (${fmtGB(kvGB)} GB) lives in ${kvTier === 'vram' ? 'VRAM' : 'RAM'}.`;
            } else {
                status = 'warn';
                badge = 'DENSE \u00b7 SSD STREAMING';
                title = 'Runs, but dense streaming is impractical';
                detail = `A dense model re-reads every layer's weights for every token. ${fmtGB(ssdW)} GB on NVMe will make decode extremely slow — use more RAM, a smaller quant, or an MoE model instead.`;
            }
        } else if (placement === 'unified' && ssdW <= 0.01) {
            status = 'good';
            badge = 'FITS \u00b7 UNIFIED MEMORY';
            title = 'Fits in unified memory';
            detail = `All ${fmtGB(weightGB)} GB of weights and ${fmtGB(kvGB)} GB of KV cache fit in ${ram} GB of unified memory with ${fmtGB(osReserve)} GB reserved for the OS. Decode is bound by the unified memory bandwidth (${ramBW || 0} GB/s).`;
        } else if (vramW > 0.01 && ramW <= 0.01) {
            status = 'good';
            badge = 'FITS \u00b7 VRAM';
            title = 'Fits fully in VRAM';
            detail = `All ${fmtGB(weightGB)} GB of weights and ${fmtGB(kvGB)} GB of KV cache fit in ${vram} GB of VRAM — no RAM spill and no SSD streaming.`;
        } else {
            status = 'good';
            const cpuLike = placement === 'cpu' || vram <= 0;
            badge = cpuLike ? 'FITS \u00b7 CPU + RAM' : 'FITS \u00b7 RAM + VRAM';
            title = cpuLike ? 'Runs from system RAM' : 'Fits in RAM + VRAM — no SSD streaming';
            detail = cpuLike
                ? `CPU-only mode keeps ${fmtGB(ramW)} GB of weights and ${fmtGB(kvGB)} GB of KV cache in system RAM. Decode is bound by DDR bandwidth (${ramBW || 0} GB/s), not the GPU.`
                : `${fmtGB(vramW)} GB of weights sit in VRAM and ${fmtGB(ramW)} GB in system RAM; KV cache (${fmtGB(kvGB)} GB) is in ${kvTier === 'vram' ? 'VRAM' : 'RAM'}. Nothing is streamed from the SSD.`;
        }

        const advice = [];
        if (weightGB > 0) {
            if (!storageFeasible) {
                advice.push(`Free ${fmtGB(storageShortfall)} GB more on the SSD — the model file alone needs ${fmtGB(weightGB)} GB.`);
            }
            if (vramShortfall > 0) {
                advice.push(`Add ${fmtGB(vramShortfall)} GB more VRAM, or switch Placement to Auto to use RAM and NVMe.`);
            }
            if (kvOverflow > 0) {
                const maxCtx = kvBytesPerToken > 0 ? Math.floor((usableRAM * GB) / kvBytesPerToken) : context;
                advice.push(`KV cache needs ${fmtGB(kvGB)} GB at ${formatContext(context)}. Fit it in ${fmtGB(usableRAM)} GB of usable RAM at ${formatContext(Math.max(2048, maxCtx))} tokens, choose a more efficient KV profile, or add RAM.`);
            }
            if (feasible && storageFeasible && streaming) {
                if (placement === 'unified') {
                    const needPool = weightGB + kvGB + clamp((weightGB + kvGB) * 0.25, 3, 24);
                    advice.push(`Add about ${fmtGB(Math.max(0, needPool - ram))} GB more unified memory to keep every weight in RAM and remove SSD streaming.`);
                } else if (placement === 'cpu' || vram <= 0) {
                    const needRam = weightGB + kvGB + clamp((weightGB + kvGB) * 0.2, 2.5, 24);
                    const target = nextNiceRam(needRam);
                    if (target > ram) advice.push(`Add ${target - ram} GB RAM (to ${target} GB) to keep every weight and the KV cache in system RAM and remove SSD streaming.`);
                } else {
                    const neededWithGpu = weightGB - usableVRAM + kvGB + osReserve;
                    if (neededWithGpu > ram + 0.5) {
                        const target = nextNiceRam(neededWithGpu);
                        advice.push(`Add ${target - ram} GB RAM (to ${target} GB) to keep every weight in memory with the same ${vram} GB GPU and remove SSD streaming.`);
                    }
                    const needVram = weightGB + kvGB + vramReserve;
                    if (needVram > vram) {
                        advice.push(`Or add ${fmtGB(needVram - vram)} GB more VRAM to run the whole model on the GPU.`);
                    }
                }
                if (isMoE) {
                    advice.push(`Only ${fmtGB(ssdActiveGB)} GB is read from NVMe per token thanks to MoE routing and hot-expert caching — adding RAM helps more than a faster SSD.`);
                } else {
                    advice.push('Dense models stream every layer each token. Prefer a smaller quant, more RAM, or an MoE model with a small active-parameter count.');
                }
            } else if (feasible && storageFeasible && !streaming) {
                const needVram = weightGB + kvGB + vramReserve;
                if (placement !== 'unified' && needVram > vram && vram > 0) {
                    advice.push(`No SSD streaming. Add ${fmtGB(needVram - vram)} GB more VRAM (to about ${nextNiceRam(needVram)} GB) to fit fully on the GPU.`);
                } else if (placement === 'cpu' || vram <= 0) {
                    advice.push('CPU + RAM mode: weights and KV cache are resident in RAM. Faster DDR bandwidth is the main lever for decode speed.');
                } else if (placement === 'unified') {
                    advice.push('Unified memory: weights and KV cache share the same pool. Faster LPDDR bandwidth is the main lever for decode speed.');
                } else {
                    advice.push('Fully resident — no streaming and no RAM spill. Decode is limited by GPU memory bandwidth.');
                }
                if (kvTier === 'ram' && vram > 0 && placement === 'auto') {
                    const needKvVram = Math.max(0, kvGB - Math.max(0, usableVRAM - vramW));
                    if (needKvVram > 0.5) {
                        advice.push(`KV cache (${fmtGB(kvGB)} GB) sits in RAM. About ${fmtGB(needKvVram)} GB more VRAM would move attention onto the GPU.`);
                    }
                }
            }
        }

        // KV efficiency comparison against legacy BF16 MHA at the same context.
        const legacyKvGB = (LEGACY_MHA_BYTES_PER_TOKEN * context) / GB;
        const kvRatio = kvGB > 0 ? legacyKvGB / kvGB : Infinity;

        return {
            placement,
            input: {
                totalParams, activeParams, weightGB, context, placement, vram, gpuBW,
                ram, ramBW, ssdRead, freeSSD, kvProfile: kvProfileId, kvBytesPerToken
            },
            isMoE,
            activeWeightGB,
            weightGB,
            kvGB,
            kvBytesPerToken,
            kvFixed: kvProfile.fixedGB != null,
            legacyKvGB,
            kvRatio,
            vram,
            ram,
            ssdRead,
            freeSSD,
            vramReserve,
            usableVRAM,
            osReserve,
            usableRAM,
            vramW,
            ramW,
            ssdW,
            kvTier,
            usedVRAM,
            usedRAM,
            storageShortfall,
            storageFeasible,
            vramShortfall,
            kvOverflow,
            feasible: feasible && storageFeasible,
            status,
            badge,
            title,
            detail,
            advice,
            decodeTokS,
            ssdActiveGB,
            ramActiveGB,
            vramActiveGB,
            bottleneck,
            ssdEffectiveRead: Math.min(ssdRead * 0.55, 5.0)
        };
    }

    // Card hints are evaluated at a modest default context; the full calculator
    // lets visitors change it.
    const CARD_CONTEXT = 16384;
    const CARD_VRAM_TIERS = [8, 12, 16, 24, 32, 48, 80, 96];

    function cardBaseRam(vram) {
        return vram <= 16 ? 16 : vram <= 48 ? 32 : 64;
    }

    /**
     * Catalog-card hardware hint: the smallest practical setup for the selected
     * GGUF file, evaluated with the same placement engine as the calculator.
     *
     * MoE and dense models are deliberately treated differently:
     *  - MoE: only a few active parameters are read per token, so the model can
     *    live in system RAM (and stream cold experts from NVMe). The minimum is
     *    8 GB VRAM + enough RAM to avoid streaming (up to 64 GB), or
     *    8 GB VRAM + 64 GB RAM + NVMe streaming for larger builds.
     *  - Dense: every weight is read for every token, so NVMe streaming is
     *    impractical. The minimum is the smallest GPU tier that holds the whole
     *    model in VRAM, or in VRAM + RAM for builds above 96 GB.
     */
    function estimateCard(fileSizeBytes, options) {
        const opts = options || {};
        const weightGB = Math.max(0, num(fileSizeBytes, 0)) / GIB;
        const isMoE = !!opts.isMoE;
        const context = Math.max(2048, num(opts.context, CARD_CONTEXT));
        const kvProfile = KV_PROFILES[opts.kvProfile] ? opts.kvProfile : 'gqa-fp8';
        const kvGB = kvSizeGB(kvProfile, null, context);

        if (weightGB <= 0) {
            return { vram: 0, ram: 8, stream: false, weightGB: 0, tier: 'unknown', isMoE, kvGB: 0, context, kvProfile };
        }

        const totalParams = Math.max(0, num(opts.totalParams, 0));
        const activeParams = totalParams > 0
            ? clamp(num(opts.activeParams, totalParams), 0, totalParams)
            : 0;
        const base = {
            totalParams,
            activeParams,
            weightGB,
            context,
            kvProfile,
            placement: 'auto',
            gpuBW: 360,
            ramBW: 90,
            ssdRead: 7,
            freeSSD: weightGB + 64
        };
        const run = (vram, ram) => calculate(Object.assign({}, base, { vram, ram }));
        const result = (vram, ram, stream, tier) => ({
            vram, ram, stream, tier, weightGB, isMoE, kvGB, context, kvProfile
        });

        if (isMoE) {
            // Tiny MoE that fits entirely on an 8 GB GPU.
            const tiny = run(8, 16);
            if (tiny.feasible && tiny.ssdW <= 0.01 && tiny.ramW <= 0.01) {
                return result(8, 16, false, 'vram');
            }
            // 8 GB VRAM + the smallest RAM that keeps every weight in memory.
            for (const ram of [16, 24, 32, 48, 64]) {
                const res = run(8, ram);
                if (res.feasible && res.ssdW <= 0.01) return result(8, ram, false, 'hybrid');
            }
            // Budget setup: 8 GB VRAM + 64 GB RAM, cold experts stream from NVMe.
            return result(8, 64, true, 'stream');
        }

        // Dense: smallest GPU tier that holds weights + KV cache fully in VRAM.
        for (const vram of CARD_VRAM_TIERS) {
            const ram = cardBaseRam(vram);
            const res = run(vram, ram);
            if (res.feasible && res.ssdW <= 0.01 && res.ramW <= 0.01) {
                return result(vram, ram, false, 'vram');
            }
        }
        // Dense model larger than one GPU: keep it in VRAM + RAM (no streaming).
        for (const ram of NICE_RAM) {
            if (ram < 16) continue;
            const res = run(80, ram);
            if (res.feasible && res.ssdW <= 0.01) return result(80, ram, false, 'hybrid');
        }
        // Extremely large dense builds: fall back to streaming.
        return result(80, nextNiceRam(weightGB + 2), true, 'stream');
    }

    function formatContext(context) {
        if (context >= 1000000) return `${(context / 1000000).toFixed(context % 1000000 === 0 ? 0 : 1)}M`;
        if (context >= 1000) return `${Math.round(context / 1000)}K`;
        return `${context}`;
    }

    function fmtGB(value) {
        if (!Number.isFinite(value)) return '—';
        if (value >= 100) return String(Math.round(value * 10) / 10);
        if (value >= 10) return value.toFixed(1);
        return value.toFixed(2);
    }

    function fmtSpeed(value) {
        if (!Number.isFinite(value) || value <= 0) return '—';
        if (value >= 100) return String(Math.round(value));
        if (value >= 10) return value.toFixed(0);
        return value.toFixed(1);
    }

    /* ---------------------------------------------------------------------
     * Catalog helpers — let the simple picker work from a model name and a
     * GGUF file alone, without asking the visitor about MoE, dense or KV.
     * ------------------------------------------------------------------- */

    // Approximate bits per weight for catalog formats that are not in QUANTS
    // (e.g. UD-Q4_K_XL, IQ4_NL, MXFP4_MOE).
    function quantBpw(quant) {
        const id = String(quant || '').toUpperCase();
        if (QUANTS[quant]) return QUANTS[quant].bpw;
        if (id.includes('BF16') || id === 'F16' || id === 'FP16') return 16;
        if (id.includes('FP8') || id === 'Q8_0') return 8.5;
        if (id.includes('MXFP4')) return 4.25;
        if (id.includes('TQ1') || id.includes('TQ2')) return 1.6;
        const match = id.match(/I?Q(\d+(?:\.\d+)?)/);
        if (match) return parseFloat(match[1]) + 0.35;
        return 4.8;
    }

    // The catalog stores some files with quantFormat "Unknown" even though the
    // filename carries the real format (UD-Q4_K_XL, IQ4_NL, MXFP4_MOE, ...).
    function resolveQuantFormat(file) {
        const raw = String((file && file.quantFormat) || '').trim();
        if (raw && raw.toLowerCase() !== 'unknown') return raw;
        const name = String((file && (file.filename || file.modelName)) || '');
        const match = name.match(/(?:^|[-/_.])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)+|I?Q\d|TQ\d_\d|BF16|F16|FP8|MXFP4(?:_MOE)?))(?=[-/_.]|\.gguf|$)/i);
        return match ? match[1].toUpperCase() : 'GGUF';
    }

    // Best-guess KV-cache profile from the model family name.
    function inferKvProfile(name) {
        const s = String(name || '').toLowerCase();
        if (/deepseek/.test(s) && /v4[._]1/.test(s)) return 'csa2-fp4';
        if (/deepseek/.test(s) && /\bv4\b/.test(s)) return 'mla-v4-fp8';
        if (/deepseek/.test(s) && /(r1|v3)/.test(s)) return 'mla-fp8';
        if (/qwen4/.test(s) && /a3b/.test(s)) return 'linear';
        return 'gqa-fp8';
    }

    // Total / active parameters from a model name ("Qwen4 35b A3b" → 35B / 3B),
    // falling back to an estimate from the real file size when the name has none.
    function inferModelInfo(model, quant, fileSizeBytes) {
        const name = String((model && model.modelName) || '');
        const cleaned = name.replace(/\bA\d+(?:\.\d+)?\s*B\b/gi, ' ');
        const totals = [];
        const re = /(\d+(?:\.\d+)?)\s*B(?![A-Za-z0-9])/gi;
        let m;
        while ((m = re.exec(cleaned)) !== null) totals.push(parseFloat(m[1]));
        const activeMatch = name.match(/\bA(\d+(?:\.\d+)?)\s*B(?![A-Za-z0-9])/i);
        const weightGB = Math.max(0, num(fileSizeBytes, 0)) / GIB;
        let total = totals.length ? Math.max.apply(null, totals) : 0;
        let estimated = false;
        if (!(total > 0)) {
            total = Math.round(((weightGB * 8) / (quantBpw(quant) * 1.01)) * 10) / 10;
            if (!(total > 0)) total = 1;
            estimated = true;
        }
        const capability = String((model && model.modelCapability) || '').toLowerCase();
        const lowerName = name.toLowerCase();
        // DeepSeek V2/V3/R1/V4/V4.1 families are MoE even when the catalog tag
        // says "text" and the name has no "A?B" token. Distill / small dense
        // finetunes that merely mention DeepSeek in their name are not.
        const deepseekFamily = /\bdeepseek\b/.test(lowerName) && /\b(v[234]|r1)\b/.test(lowerName);
        const deepseekDense = /\bdistill\b/.test(lowerName)
            || (deepseekFamily && /\b(qwen|llama|gemma|mistral)\b/.test(lowerName))
            || (deepseekFamily && !estimated && total > 0 && total < 60);
        const isMoE = capability === 'moe'
            || /\bmoe\b/i.test(name)
            || /mixture[- ]of[- ]experts/i.test(name)
            || !!activeMatch
            || (deepseekFamily && !deepseekDense);
        let active;
        if (activeMatch) active = Math.min(total, parseFloat(activeMatch[1]));
        else if (isMoE) active = Math.max(0.5, Math.round(total * 0.1 * 10) / 10);
        else active = total;
        return { total, active, isMoE, estimated, weightGB };
    }

    /* ---------------------------------------------------------------------
     * Capability classification — input / output modalities from the model
     * name (the catalog's single modelCapability tag is too coarse: it tags
     * image generators as "vision", TTS as "code", and uses "moe" for
     * architecture, hiding what the model actually takes and returns).
     * ------------------------------------------------------------------- */

    const MODALITY_LABELS = {
        text: 'Text',
        image: 'Image',
        audio: 'Audio',
        video: 'Video',
        embedding: 'Embedding',
        score: 'Score'
    };

    function classifyModalities(model) {
        const rawName = String((model && model.modelName) || '');
        const modelId = String((model && model.modelId) || '');
        const raw = `${rawName} ${modelId}`.toLowerCase();
        const n = ` ${raw.replace(/[^a-z0-9]+/g, ' ').trim()} `;
        const cap = String((model && model.modelCapability) || '').toLowerCase();
        const has = (re) => re.test(n);
        const res = (input, output, task, taskLabel) => ({ input, output, task, taskLabel });

        // NOTE: the catalog's modelCapability tag is intentionally NOT used for
        // vision/code/moe: it comes from noisy repo tags (e.g. "mtp" tags mark
        // text-only models as "vision", TTS models as "code", and every MoE as
        // "moe" even when it is also multimodal). Only "audio" is kept as a
        // last-resort hint for obscure speech checkpoints. Model name + repo id
        // are the source of truth below.

        // Embedding / reranker models (before vision: "Qwen3 Vl Embedding",
        // "Jina Embeddings Omni" are embedding models, not chat models).
        const clipCue = /\b\w*clip\b|\bsiglip\b/.test(raw);
        if (has(/\b(embedding\w*|embeddings|embed|reranker|rerank|retrieval)\b/)
            || /\b(bge|e5|gte|minilm|nomic-embed|sentence-transformers)\b/.test(raw)
            || clipCue) {
            const input = (clipCue || has(/\b(vl|vision|image|multimodal|omni|gemma 3|gemma 4)\b/))
                ? ['text', 'image'] : ['text'];
            if (has(/\b(reranker|rerank)\b/)) return res(input, ['score'], 'rerank', 'Reranker');
            return res(input, ['embedding'], 'embedding', 'Embeddings');
        }

        // Pipeline components (text encoders / VAEs) are not chat models.
        if (has(/\b(text ?encoders?|vae)\b/)) {
            return res(['text'], ['embedding'], 'text-encoder', 'Text encoder');
        }

        // Image generation / editing.
        const imageEdit = has(/\b(image edit|image editing|edit|editing|kontext|i2i|img2img|inpaint|outpaint|pe i2i|seededit)\b/);
        const imageGen = imageEdit
            || has(/\b(z image|zimage|qwen image|stable diffusion|sdxl|sd3|sd xl|diffusion|hidream|chroma|playground|pixart|kandinsky|imagen|image gen|image generation|image turbo|t2i|text to image|omnigen\d*|dreamomni\d*|seedream|lumina|sana|janus)\b/)
            || /\bflux/.test(raw)
            || (has(/\bimage\b/) && !has(/\b(caption|captioning|understanding|embedding|retrieval|ocr|classifier|detection|segmentation)\b/));
        if (imageGen) {
            if (imageEdit) return res(['text', 'image'], ['image'], 'image-edit', 'Image editing');
            return res(['text'], ['image'], 'image-gen', 'Text-to-image');
        }

        // Video generation (families like LTX / Wan, or "video" without
        // understanding cues such as VL / Instruct / Omni).
        const videoGen = has(/\b(ltx|wan\d*|cogvideo|mochi|hunyuan video|seedance|framepack|text to video|t2v|i2v|video gen|video generation|image to video|veo|sora|kling|hailuo)\b/)
            || (has(/\bvideo\b/) && !has(/\b(vl|vision|vlm|instruct|omni|caption|understanding|chat|llava|qa)\b/));
        if (videoGen) {
            if (has(/\b(i2v|image to video)\b/)) return res(['text', 'image'], ['video'], 'video-gen', 'Image-to-video');
            return res(['text'], ['video'], 'video-gen', 'Text-to-video');
        }

        // OCR: image → text.
        if (has(/\bocr\b/) || has(/\b(text recognition|document parser)\b/)) {
            return res(['image'], ['text'], 'ocr', 'OCR');
        }

        // Speech-to-text (ASR / diarization / forced alignment).
        if (has(/\b(asr|whisper|speech to text|stt|transcribe|transcription|parakeet|canary|sense ?voice|diariz\w*|sortformer|forced aligner|speech recognition|audio to text|speech streaming|superwhisper)\b/)) {
            return res(['audio'], ['text'], 'asr', 'Speech-to-text');
        }

        // Vision / video-language cues. Used by the coding branch (so a
        // vision-capable coder keeps its image input) and the vision branch.
        // Name/repo cues only — the catalog's "vision" tag also lands on
        // text-only models with MTP tags.
        const visionCue = has(/\b(vl|vlm|vision\w*|visual|llava|pixtral|smolvlm\d*|internvl\d*|vintern|minicpm v|minicpmv|minicpm llama3 v|molmo\d*|paligemma\d*|idefics\d*|moondream|cogvlm|fuyu|kimi vl|step 1v|video llava|granite vision|phi 3 5 vision|llama 3 2 vision|mistral small 3 1|mistral small 3 2|medgemma)\b/)
            || has(/\bgemma 3 (?:4b|12b|27b)\b/)
            || has(/\bglm \d+(?: \d+)?v\b/)
            || has(/\bqwen3 8 flash\b/);

        // Coding models — checked before omni / gemma / vision so "Coder"
        // finetunes (even of multimodal bases) stay coding models.
        // "omnicoder" etc. are matched on raw text because they have no word
        // boundary before "coder".
        const codingCue = /coder|codestral|codellama|deepcoder|wizardcoder|starcoder|codegen|magicoder|omnicoder|phind|devstral|openhands|nl2sh|swebench/.test(raw)
            || has(/\b(coding|code|codex|swe bench)\b/);
        if (codingCue) {
            const input = ['text'];
            if (visionCue) input.push('image');
            return res(input, ['text'], 'coding', 'Coding');
        }

        // True omni models (Qwen2.5/3-Omni, LFM3-Omni, D1-Omni, Nemotron Omni,
        // MiniCPM-o) are any-to-any: text, image, audio and video in; text and
        // synthesized speech out. Checked before TTS so an omni model with a
        // "speech" / "audio" variant stays a chat model instead of becoming TTS.
        if (has(/\b(omni|any to any|minicpm o)\b/)) {
            return res(
                ['text', 'image', 'audio', 'video'],
                ['text', 'audio'],
                'omni',
                'Omni · multimodal chat'
            );
        }

        // Gemma 3n / Gemma 4: text, image, audio and video in, text out.
        // Gemma 4's 12B / E2B / E4B builds accept native audio; 26B / 31B do
        // not. "Text Only" builds stay text-only. Names that explicitly say
        // voice/tts stay TTS below.
        const gemma4 = /gemma ?4/i.test(raw);
        const gemma3n = has(/\bgemma 3n\b/);
        if ((gemma3n || gemma4) && !has(/\b(tts|voice|speech|text only)\b/)) {
            const input = ['text', 'image'];
            if (gemma3n || has(/\b(12b|e2b|e4b)\b/)) input.push('audio');
            input.push('video');
            return res(input, ['text'], 'omni', 'Multimodal chat');
        }

        // Generic "multimodal" models only advertise the modalities named in
        // the title (avoid claiming audio/video for every multimodal finetune).
        if (has(/\bmultimodal\b/)) {
            const input = ['text', 'image'];
            if (has(/\b(audio|speech|voice|sound)\b/)) input.push('audio');
            if (has(/\bvideo\b/)) input.push('video');
            return res(input, ['text'], 'omni', 'Multimodal chat');
        }

        // Text-to-speech and music generation (text → audio).
        const musicGen = (has(/music/) && !has(/\b(flamingo|recommender|annotation|understanding|analysis)\b/))
            || has(/\b(acestep|ace step|zen musician|audiogen|stable audio|musicgen|minimax music|yue\d*|riffusion|songgen|diffrhythm)\b/);
        const audioOut = musicGen
            || has(/\b(tts|text to speech|speech synthesis|speech|voice|parler|orpheus|kokoro|chatterbox|vieneu|muyan|svara|sanotts|kitten tts|magpie tts|kani tts|lunavox|spark tts|audio8|persona voice|azurra voice|zonos\d*|neutts|sopro|voxtream\d*|plapre|tiny voca|orukeet|localvqe|velvetvoice|phonon|breeze tts|vibevoice|omniaudio)\b/)
            || /tts|voice/.test(raw);
        if (audioOut) {
            if (musicGen && !/tts/.test(raw)) {
                return res(['text'], ['audio'], 'music', 'Text-to-music');
            }
            return res(['text'], ['audio'], 'tts', 'Text-to-speech');
        }

        // Audio understanding / speech chat (audio → text).
        if (has(/\b(audio|sound|music flamingo|music recommender|voxtral|ultravox|ichigo|listenx)\b/)) {
            return res(['text', 'audio'], ['text'], 'audio', 'Audio understanding');
        }

        // Vision / video-language understanding (name/repo cues only).
        if (visionCue) {
            const input = ['text', 'image'];
            if (has(/\bvideo\b/)) input.push('video');
            return res(input, ['text'], 'vision', input.includes('video') ? 'Video understanding' : 'Image understanding');
        }

        // Plain text models.
        if (has(/\b(reasoning|thinking|thinker|reasoner|reason|r1|o1|o3)\b/) || /thinker/i.test(raw)) {
            return res(['text'], ['text'], 'reasoning', 'Reasoning');
        }

        // The catalog knows this is an audio model, but the name carries no
        // cue: most of these are speech synthesis checkpoints.
        if (cap === 'audio') {
            return res(['text'], ['audio'], 'tts', 'Text-to-speech');
        }
        return res(['text'], ['text'], 'chat', 'Text chat');
    }

    /**
     * Everything a model card needs to explain a model: architecture/params,
     * modality I/O and the KV profile used for the hardware hint.
     */
    function analyzeModel(model, file) {
        const m = model || {};
        const f = file || (Array.isArray(m.files) && m.files.length ? m.files[0] : m);
        const quant = resolveQuantFormat(f);
        const info = inferModelInfo(m, quant, f.fileSize);
        const modalities = classifyModalities(m);
        return {
            isMoE: info.isMoE,
            totalParams: info.total,
            activeParams: info.active,
            paramsEstimated: info.estimated,
            weightGB: info.weightGB,
            quant,
            kvProfile: inferKvProfile(m.modelName),
            input: modalities.input,
            output: modalities.output,
            task: modalities.task,
            taskLabel: modalities.taskLabel
        };
    }

    const api = {
        GB, GIB, QUANTS, KV_PROFILES, MODEL_PRESETS, GPU_PRESETS, RAM_OPTIONS,
        SSD_PRESETS, SCENARIOS, LEGACY_MHA_BYTES_PER_TOKEN, MODALITY_LABELS,
        CARD_CONTEXT, CARD_VRAM_TIERS,
        quantWeightGB, kvSizeGB, calculate, estimateCard, nextNiceRam,
        formatContext, fmtGB, fmtSpeed,
        quantBpw, resolveQuantFormat, inferKvProfile, inferModelInfo,
        classifyModalities, analyzeModel
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (global) {
        global.HardwareCalc = api;
    }

    /* ---------------------------------------------------------------------
     * DOM controller (browser only)
     * ------------------------------------------------------------------- */
    if (typeof document === 'undefined') return;

    function optionHTML(items) {
        return items.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join('');
    }

    function esc(value) {
        return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[ch]));
    }

    /* ---------------------------------------------------------------------
     * Custom dropdown for the calculator's <select> elements.
     *
     * Native <select> popups are drawn by the browser/OS and ignore page CSS:
     * on some Chrome/Windows setups the popup grows wider than the viewport and
     * drifts to the right, and its white list ignores the dark theme. This
     * replaces the popup with an in-page listbox that is always exactly as wide
     * as its field, while the real <select> stays in the DOM as the value
     * source (hidden) so all existing change listeners keep working.
     * ------------------------------------------------------------------- */
    const selectRegistry = new Set();
    let selectGlobalsBound = false;

    function bindSelectGlobals() {
        if (selectGlobalsBound) return;
        selectGlobalsBound = true;
        const closeAll = (keep) => {
            selectRegistry.forEach((inst) => {
                if (inst.isOpen() && (!keep || !keep(inst))) inst.close();
            });
        };
        document.addEventListener('pointerdown', (event) => {
            closeAll((inst) => inst.wrap.contains(event.target));
        }, true);
        window.addEventListener('scroll', (event) => {
            closeAll((inst) => inst.popup.contains(event.target));
        }, { capture: true, passive: true });
        window.addEventListener('resize', () => closeAll(null));
    }

    function enhanceSelect(select) {
        if (!select || select.dataset.hselReady === '1') return null;
        bindSelectGlobals();
        select.dataset.hselReady = '1';

        const wrap = document.createElement('div');
        wrap.className = 'hsel';
        select.parentNode.insertBefore(wrap, select);
        wrap.appendChild(select);
        select.hidden = true;
        select.setAttribute('tabindex', '-1');
        select.setAttribute('aria-hidden', 'true');

        const listId = `${select.id || 'hsel'}-list`;
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'hsel-trigger';
        trigger.setAttribute('role', 'combobox');
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.setAttribute('aria-controls', listId);
        trigger.innerHTML = '<span class="hsel-value"></span>'
            + '<svg class="hsel-caret" viewBox="0 0 20 20" fill="none" aria-hidden="true">'
            + '<path d="m6 8 4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
            + '</svg>';
        wrap.appendChild(trigger);

        const popup = document.createElement('div');
        popup.className = 'hsel-popup';
        popup.hidden = true;
        popup.innerHTML = `<ul class="hsel-list" id="${listId}" role="listbox" tabindex="-1"></ul>`;
        wrap.appendChild(popup);

        const list = popup.querySelector('.hsel-list');
        const valueEl = trigger.querySelector('.hsel-value');
        let activeIndex = -1;
        let opened = false;

        const items = () => Array.from(list.children);

        function sync() {
            const opt = select.options[select.selectedIndex];
            const label = opt ? opt.textContent : '';
            if (valueEl.textContent !== label) valueEl.textContent = label;
            trigger.disabled = select.disabled;
            if (opened) {
                items().forEach((li, i) => {
                    const selected = i === select.selectedIndex;
                    li.classList.toggle('is-selected', selected);
                    li.setAttribute('aria-selected', selected ? 'true' : 'false');
                });
            }
        }

        function build() {
            list.innerHTML = '';
            Array.from(select.options).forEach((opt, i) => {
                const li = document.createElement('li');
                li.className = 'hsel-option' + (i === select.selectedIndex ? ' is-selected' : '');
                li.id = `${select.id || 'hsel'}-opt-${i}`;
                li.setAttribute('role', 'option');
                li.setAttribute('aria-selected', i === select.selectedIndex ? 'true' : 'false');
                li.textContent = opt.textContent;
                li.addEventListener('mousemove', () => setActive(i));
                li.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    choose(i);
                });
                list.appendChild(li);
            });
        }

        function setActive(index) {
            const all = items();
            if (!all.length) return;
            activeIndex = (index + all.length) % all.length;
            all.forEach((li, i) => li.classList.toggle('is-active', i === activeIndex));
            trigger.setAttribute('aria-activedescendant', all[activeIndex].id);
            // Scroll only the list box (scrollIntoView would also scroll the page,
            // which closes the popup through the window scroll listener).
            const li = all[activeIndex];
            const top = li.offsetTop;
            const bottom = top + li.offsetHeight;
            if (top < popup.scrollTop) popup.scrollTop = Math.max(0, top - 6);
            else if (bottom > popup.scrollTop + popup.clientHeight) popup.scrollTop = bottom - popup.clientHeight + 6;
        }

        function open() {
            if (opened || trigger.disabled) return;
            selectRegistry.forEach((inst) => { if (inst !== instance && inst.isOpen()) inst.close(); });
            build();
            opened = true;
            popup.hidden = false;
            popup.classList.remove('is-up');
            wrap.classList.add('is-open');
            trigger.setAttribute('aria-expanded', 'true');
            // Flip above the field when there is not enough room below.
            const rect = popup.getBoundingClientRect();
            if (rect.bottom > window.innerHeight - 8 && rect.top > rect.height + 16) {
                popup.classList.add('is-up');
            }
            setActive(select.selectedIndex);
        }

        function close(focusTrigger) {
            if (!opened) return;
            opened = false;
            popup.hidden = true;
            popup.classList.remove('is-up');
            wrap.classList.remove('is-open');
            trigger.setAttribute('aria-expanded', 'false');
            trigger.removeAttribute('aria-activedescendant');
            activeIndex = -1;
            if (focusTrigger) trigger.focus();
        }

        function choose(index) {
            const opt = select.options[index];
            if (!opt) return;
            const changed = select.selectedIndex !== index;
            select.selectedIndex = index;
            sync();
            close(true);
            if (changed) select.dispatchEvent(new Event('change', { bubbles: true }));
        }

        trigger.addEventListener('click', (event) => {
            event.preventDefault();
            if (opened) close(true); else open();
        });

        trigger.addEventListener('keydown', (event) => {
            const key = event.key;
            if (key === 'ArrowDown' || key === 'ArrowUp') {
                event.preventDefault();
                if (!opened) open();
                else setActive(activeIndex + (key === 'ArrowDown' ? 1 : -1));
            } else if (key === 'Enter' || key === ' ') {
                event.preventDefault();
                if (opened && activeIndex >= 0) choose(activeIndex);
                else if (opened) close(true);
                else open();
            } else if (key === 'Escape') {
                if (opened) { event.preventDefault(); close(true); }
            } else if (key === 'Tab') {
                if (opened) close(false);
            } else if (key === 'Home' && opened) {
                event.preventDefault();
                setActive(0);
            } else if (key === 'End' && opened) {
                event.preventDefault();
                setActive(items().length - 1);
            } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
                const ch = key.toLowerCase();
                const options = Array.from(select.options);
                const start = activeIndex >= 0 ? activeIndex + 1 : 0;
                for (let k = 0; k < options.length; k += 1) {
                    const idx = (start + k) % options.length;
                    if (options[idx].textContent.trim().toLowerCase().startsWith(ch)) {
                        if (!opened) open();
                        setActive(idx);
                        break;
                    }
                }
            }
        });

        // Keep focus on the trigger while clicking an option.
        popup.addEventListener('mousedown', (event) => event.preventDefault());
        select.addEventListener('change', sync);

        const instance = {
            wrap,
            popup,
            sync,
            close: () => close(false),
            isOpen: () => opened
        };
        selectRegistry.add(instance);
        sync();
        return instance;
    }

    function syncEnhancedSelects() {
        selectRegistry.forEach((inst) => inst.sync());
    }

    function initCalculator() {
        const root = document.getElementById('hw-calc');
        if (!root) return;

        const $ = (id) => document.getElementById(id);
        const els = {
            modelPreset: $('hw-model-preset'),
            totalParams: $('hw-total-params'),
            activeParams: $('hw-active-params'),
            quant: $('hw-quant'),
            weightGB: $('hw-weight-gb'),
            weightHint: $('hw-weight-hint'),
            contextRange: $('hw-context-range'),
            context: $('hw-context'),
            kvProfile: $('hw-kv-profile'),
            kvBytes: $('hw-kv-bytes'),
            kvSize: $('hw-kv-size'),
            kvNote: $('hw-kv-note'),
            placement: $('hw-placement'),
            gpu: $('hw-gpu'),
            vram: $('hw-vram'),
            gpuBw: $('hw-gpu-bw'),
            ram: $('hw-ram'),
            ramBw: $('hw-ram-bw'),
            ssd: $('hw-ssd'),
            ssdFree: $('hw-ssd-free'),
            verdict: $('hw-verdict'),
            kpiVram: $('hw-kpi-vram'),
            kpiVramTag: $('hw-kpi-vram-tag'),
            kpiVramNote: $('hw-kpi-vram-note'),
            meterVram: $('hw-meter-vram'),
            kpiRam: $('hw-kpi-ram'),
            kpiRamTag: $('hw-kpi-ram-tag'),
            kpiRamNote: $('hw-kpi-ram-note'),
            meterRam: $('hw-meter-ram'),
            kpiSsd: $('hw-kpi-ssd'),
            kpiSsdTag: $('hw-kpi-ssd-tag'),
            kpiSsdNote: $('hw-kpi-ssd-note'),
            meterSsd: $('hw-meter-ssd'),
            kpiKv: $('hw-kpi-kv'),
            kpiKvTag: $('hw-kpi-kv-tag'),
            kpiKvNote: $('hw-kpi-kv-note'),
            stackBar: $('hw-stack'),
            legend: $('hw-legend'),
            weightTotal: $('hw-weight-total'),
            speed: $('hw-speed'),
            speedNote: $('hw-speed-note'),
            advice: $('hw-advice'),
            simpleModel: $('hw-simple-model'),
            simpleQuant: $('hw-simple-quant'),
            simpleVram: $('hw-simple-vram'),
            simpleRam: $('hw-simple-ram'),
            simpleModelHint: $('hw-simple-model-hint'),
            simpleQuantHint: $('hw-simple-quant-hint'),
            simpleNote: $('hw-simple-note'),
            presetChips: Array.from(root.querySelectorAll('[data-model-preset]')),
            scenarioButtons: Array.from(root.querySelectorAll('[data-scenario]')),
            contextChips: Array.from(root.querySelectorAll('[data-ctx]'))
        };

        // ---- Simple picker constants --------------------------------------
        const SIMPLE_VRAM_OPTIONS = [
            ['none', 'No dedicated GPU (CPU only)'],
            ['unified', 'Unified memory (Mac / APU)'],
            ['4', '4 GB'],
            ['6', '6 GB'],
            ['8', '8 GB'],
            ['12', '12 GB'],
            ['16', '16 GB'],
            ['24', '24 GB'],
            ['32', '32 GB'],
            ['48', '48 GB'],
            ['80', '80 GB'],
            ['96', '96 GB']
        ];
        const SIMPLE_GPU_MAP = {
            '4': { gpu: 'custom', bw: 128 },
            '6': { gpu: 'gtx-1660', bw: 192 },
            '8': { gpu: 'custom', bw: 320 },
            '12': { gpu: 'rtx-3060', bw: 360 },
            '16': { gpu: 'rtx-4060ti', bw: 288 },
            '24': { gpu: 'rtx-3090', bw: 936 },
            '32': { gpu: 'rtx-5090', bw: 1792 },
            '48': { gpu: 'custom', bw: 768 },
            '80': { gpu: 'a100', bw: 2039 },
            '96': { gpu: 'rtx-pro-6000', bw: 1792 }
        };
        const SIMPLE_VRAM_NUMS = [4, 6, 8, 12, 16, 24, 32, 48, 80, 96];
        const DEFAULT_QUANT_PREF = ['Q4_K_M', 'UD-Q4_K_XL', 'Q4_K_S', 'IQ4_XS', 'UD-IQ4_XS', 'Q4_0', 'Q5_K_M', 'Q8_0'];
        const CATALOG_LIMIT = 240;
        const CATALOG_CONTEXT = 16384;
        let simpleState = { kind: 'custom' };
        let catalogModels = [];
        let catalogByValue = new Map();

        // Populate selects from the single source of truth.
        els.modelPreset.innerHTML = optionHTML(
            Object.entries(MODEL_PRESETS).map(([id, p]) => [id, p.label])
        );
        els.quant.innerHTML = optionHTML(
            Object.entries(QUANTS).map(([id, q]) => [id, q.label])
        );
        els.kvProfile.innerHTML = optionHTML(
            Object.entries(KV_PROFILES).map(([id, k]) => [id, k.label])
        );
        els.gpu.innerHTML = optionHTML(
            Object.entries(GPU_PRESETS).map(([id, g]) => [id, g.label])
        );
        els.ram.innerHTML = optionHTML(
            RAM_OPTIONS.map((gb) => [String(gb), `${gb} GB`])
        );
        els.ssd.innerHTML = optionHTML(
            Object.entries(SSD_PRESETS).map(([id, s]) => [id, s.label])
        );
        els.simpleVram.innerHTML = optionHTML(SIMPLE_VRAM_OPTIONS);
        els.simpleRam.innerHTML = optionHTML(
            RAM_OPTIONS.map((gb) => [String(gb), `${gb} GB`])
        );
        buildSimpleModels();

        // Replace native select popups with in-page listboxes (see enhanceSelect).
        [els.simpleModel, els.simpleQuant, els.simpleVram, els.simpleRam,
            els.modelPreset, els.quant, els.kvProfile, els.placement, els.gpu, els.ram, els.ssd]
            .forEach((select) => enhanceSelect(select));

        const CTX_MIN = 2048;
        const CTX_MAX = 4194304;
        const LOG_MIN = Math.log(CTX_MIN);
        const LOG_RATIO = Math.log(CTX_MAX / CTX_MIN);

        function sliderToContext(value) {
            const t = clamp(num(value, 0), 0, 100) / 100;
            return Math.round(Math.exp(LOG_MIN + LOG_RATIO * t));
        }
        function contextToSlider(ctx) {
            const t = (Math.log(clamp(ctx, CTX_MIN, CTX_MAX)) - LOG_MIN) / LOG_RATIO;
            return Math.round(clamp(t, 0, 1) * 100);
        }
        function setContext(ctx, syncNumber = true) {
            const value = clamp(Math.round(num(ctx, 8192)), CTX_MIN, CTX_MAX);
            els.context.value = String(value);
            els.contextRange.value = String(contextToSlider(value));
            if (syncNumber) els.context.dataset.userSet = '1';
            return value;
        }

        function markWeightAuto(auto) {
            els.weightGB.dataset.manual = auto ? '0' : '1';
            if (els.weightHint) {
                els.weightHint.textContent = auto ? 'auto from params × bpw' : 'manual / preset build size';
            }
        }

        function setWeightFromQuant() {
            const total = Math.max(0, num(els.totalParams.value, 0));
            const quant = QUANTS[els.quant.value] || QUANTS['Q4_K_M'];
            els.weightGB.value = String(Math.round(quantWeightGB(total, quant.bpw) * 10) / 10);
            markWeightAuto(true);
        }

        // ---- Simple picker (model + format + PC → plain verdict) -----------
        function fmtParams(value) {
            if (!Number.isFinite(value)) return '0';
            return value >= 10 ? String(Math.round(value * 10) / 10) : String(Math.round(value * 100) / 100);
        }

        function quantLabel(quant, sizeGB) {
            const name = quant === 'GGUF' ? 'Default build' : quant;
            return `${name} — ${fmtGB(sizeGB)} GB`;
        }

        function ensureQuantOption(quant, weightGB, total) {
            const has = Array.from(els.quant.options).some((opt) => opt.value === quant);
            if (!has) {
                const opt = document.createElement('option');
                opt.value = quant;
                opt.textContent = `${quant === 'GGUF' ? 'Default' : quant} — ${quantBpw(quant).toFixed(2)} bpw`;
                els.quant.appendChild(opt);
            }
            if (!QUANTS[quant]) {
                const bpw = total > 0 && weightGB > 0
                    ? clamp((weightGB * 8) / (total * 1.01), 0.5, 16)
                    : quantBpw(quant);
                QUANTS[quant] = { label: `${quant} — ${bpw.toFixed(2)} bpw`, bpw };
            }
        }

        function sortQuantOptions(items) {
            items.sort((a, b) => parseFloat(b[1].split('—')[1]) - parseFloat(a[1].split('—')[1]));
            return items;
        }

        function populateGenericQuants(total) {
            const items = sortQuantOptions(Object.entries(QUANTS).map(([id, q]) => (
                [id, quantLabel(id, quantWeightGB(total, q.bpw))]
            )));
            els.simpleQuant.innerHTML = optionHTML(items);
            const want = els.quant.value || 'Q4_K_M';
            if (items.some((item) => item[0] === want)) els.simpleQuant.value = want;
        }

        function populatePresetQuants(presetId) {
            const preset = MODEL_PRESETS[presetId];
            const isFixed = !!(preset && !preset.custom);
            const total = isFixed ? preset.total : num(els.totalParams.value, 0);
            const items = sortQuantOptions(Object.entries(QUANTS).map(([id, q]) => {
                const size = isFixed && id === preset.quant
                    ? preset.weightGB
                    : quantWeightGB(total, q.bpw);
                return [id, quantLabel(id, size)];
            }));
            els.simpleQuant.innerHTML = optionHTML(items);
            const want = isFixed ? preset.quant : (els.quant.value || 'Q4_K_M');
            if (items.some((item) => item[0] === want)) els.simpleQuant.value = want;
        }

        function buildSimpleModels() {
            const prev = els.simpleModel.value;
            const items = [];
            Object.entries(MODEL_PRESETS).forEach(([id, preset]) => {
                if (!preset.custom) items.push([`preset:${id}`, preset.name]);
            });
            items.push(['custom', 'Custom model (edit in Advanced)']);
            catalogModels.forEach((model) => {
                items.push([`catalog:${model.modelId || model.modelName}`, model.modelName]);
            });
            els.simpleModel.innerHTML = optionHTML(items);
            const hasPrev = prev && Array.from(els.simpleModel.options).some((opt) => opt.value === prev);
            els.simpleModel.value = hasPrev ? prev : 'preset:deepseek-v4.1-flash';
        }

        function loadCatalogModels() {
            const app = window.app || window.premiumApp;
            const list = app && Array.isArray(app.models) ? app.models : [];
            if (!list.length) return;
            const sorted = list
                .filter((model) => model && model.modelName && Array.isArray(model.files) && model.files.length)
                .sort((a, b) => (b.likeCount || 0) - (a.likeCount || 0))
                .slice(0, CATALOG_LIMIT);
            catalogModels = sorted;
            catalogByValue = new Map();
            sorted.forEach((model) => catalogByValue.set(`catalog:${model.modelId || model.modelName}`, model));
            buildSimpleModels();
            syncEnhancedSelects();
        }

        function catalogQuantFiles(model) {
            const seen = new Map();
            (model.files || []).forEach((file) => {
                const size = Math.max(0, num(file.fileSize, 0));
                if (!size) return;
                const quant = resolveQuantFormat(file);
                if (!seen.has(quant)) seen.set(quant, { quant, fileSize: size });
            });
            return Array.from(seen.values()).sort((a, b) => b.fileSize - a.fileSize);
        }

        function pickDefaultQuant(files) {
            for (const quant of DEFAULT_QUANT_PREF) {
                const hit = files.find((file) => file.quant.toUpperCase() === quant);
                if (hit) return hit;
            }
            return files[Math.min(files.length - 1, Math.floor(files.length * 0.45))] || files[0];
        }

        function applyCatalogQuant(file) {
            const weight = Math.round((file.fileSize / GIB) * 100) / 100;
            els.weightGB.value = String(weight);
            markWeightAuto(false);
            if (els.weightHint) els.weightHint.textContent = 'from the GGUF file size';
            ensureQuantOption(file.quant, weight, num(els.totalParams.value, 0));
            els.quant.value = file.quant;
        }

        function applyCatalogModel(model) {
            const files = catalogQuantFiles(model);
            if (!files.length) return;
            const def = pickDefaultQuant(files);
            const info = inferModelInfo(model, def.quant, def.fileSize);
            simpleState = { kind: 'catalog', model, files, info, quant: def.quant };
            els.modelPreset.value = 'custom';
            els.simpleModel.value = `catalog:${model.modelId || model.modelName}`;
            els.simpleQuant.innerHTML = optionHTML(
                files.map((file) => [file.quant, quantLabel(file.quant, file.fileSize / GIB)])
            );
            els.simpleQuant.value = def.quant;
            els.totalParams.value = String(info.total);
            els.activeParams.value = String(info.active);
            const profileId = inferKvProfile(model.modelName);
            els.kvProfile.value = profileId;
            els.kvBytes.value = String(KV_PROFILES[profileId].bytesPerToken || 0);
            setContext(CATALOG_CONTEXT);
            updateKvNote();
            applyCatalogQuant(def);
            recalc();
        }

        function applySimpleModel(value) {
            if (String(value).indexOf('preset:') === 0) {
                applyPreset(String(value).slice(7));
                return;
            }
            if (value === 'custom') {
                simpleState = { kind: 'custom' };
                els.modelPreset.value = 'custom';
                populateGenericQuants(num(els.totalParams.value, 0));
                recalc();
                return;
            }
            const model = catalogByValue.get(value);
            if (model) applyCatalogModel(model);
        }

        function applySimpleQuant(quant) {
            if (simpleState.kind === 'preset') {
                const preset = MODEL_PRESETS[simpleState.presetId];
                els.quant.value = quant;
                if (preset && quant === preset.quant) {
                    els.weightGB.value = String(preset.weightGB);
                    markWeightAuto(false);
                    if (els.weightHint) els.weightHint.textContent = 'preset build size';
                } else {
                    setWeightFromQuant();
                }
            } else if (simpleState.kind === 'catalog') {
                const file = simpleState.files.find((item) => item.quant === quant);
                if (file) {
                    applyCatalogQuant(file);
                    simpleState.quant = quant;
                }
            } else {
                els.quant.value = quant;
                setWeightFromQuant();
            }
            recalc();
        }

        function applySimpleVram(value) {
            if (value === 'unified') {
                els.placement.value = 'unified';
                els.gpu.value = 'none';
                els.vram.value = '0';
                els.gpuBw.value = '0';
                els.ramBw.value = '256';
            } else if (value === 'none') {
                els.placement.value = 'auto';
                els.gpu.value = 'none';
                els.vram.value = '0';
                els.gpuBw.value = '0';
                if (num(els.ramBw.value, 90) > 128) els.ramBw.value = '90';
            } else {
                const map = SIMPLE_GPU_MAP[value];
                if (!map) return;
                els.placement.value = 'auto';
                els.gpu.value = map.gpu;
                els.vram.value = value;
                els.gpuBw.value = String(map.bw);
                if (num(els.ramBw.value, 90) > 128) els.ramBw.value = '90';
            }
            recalc();
        }

        function applySimpleRam(value) {
            const ram = String(Math.max(0, Math.round(num(value, 0))));
            if (!Array.from(els.ram.options).some((opt) => opt.value === ram)) {
                const opt = document.createElement('option');
                opt.value = ram;
                opt.textContent = `${ram} GB`;
                els.ram.appendChild(opt);
            }
            els.ram.value = ram;
            recalc();
        }

        function setSimpleCustom() {
            if (simpleState.kind === 'custom') return;
            simpleState = { kind: 'custom' };
            els.modelPreset.value = 'custom';
            if (Array.from(els.simpleModel.options).some((opt) => opt.value === 'custom')) {
                els.simpleModel.value = 'custom';
            }
            populateGenericQuants(num(els.totalParams.value, 0));
        }

        function syncSimpleControls() {
            const placement = els.placement.value;
            const vram = num(els.vram.value, 0);
            let vramVal = 'none';
            if (placement === 'unified') {
                vramVal = 'unified';
            } else if (vram > 0) {
                let best = SIMPLE_VRAM_NUMS[0];
                SIMPLE_VRAM_NUMS.forEach((n) => {
                    if (Math.abs(n - vram) < Math.abs(best - vram)) best = n;
                });
                vramVal = String(best);
            }
            if (els.simpleVram.value !== vramVal) els.simpleVram.value = vramVal;

            const ramVal = String(Math.round(num(els.ram.value, 0)));
            if (els.simpleRam.value !== ramVal) {
                if (!Array.from(els.simpleRam.options).some((opt) => opt.value === ramVal)) {
                    els.simpleRam.insertAdjacentHTML('beforeend', `<option value="${esc(ramVal)}">${esc(ramVal)} GB</option>`);
                }
                els.simpleRam.value = ramVal;
            }

            const quant = els.quant.value;
            if (quant && els.simpleQuant.value !== quant
                && Array.from(els.simpleQuant.options).some((opt) => opt.value === quant)) {
                els.simpleQuant.value = quant;
            }
        }

        function modelLabel() {
            if (simpleState.kind === 'preset') {
                const preset = MODEL_PRESETS[simpleState.presetId];
                if (preset) return preset.name;
            }
            if (simpleState.kind === 'catalog' && simpleState.model) return simpleState.model.modelName;
            const preset = MODEL_PRESETS[els.modelPreset.value];
            return preset ? preset.name : 'Custom model';
        }

        function describeSimple() {
            const total = num(els.totalParams.value, 0);
            const active = num(els.activeParams.value, 0);
            const weight = num(els.weightGB.value, 0);
            const quant = els.simpleQuant.value || els.quant.value;
            const isMoE = total > 0 && active > 0 && active < total * 0.9;
            const name = modelLabel();
            const estimated = simpleState.kind === 'catalog' && simpleState.info && simpleState.info.estimated;
            let text = '';
            if (total > 0) {
                const totalStr = `${fmtParams(total)}B${estimated ? ' (estimated from the file size)' : ''}`;
                if (isMoE) {
                    text += `<strong>${esc(name)}</strong> is a mixture-of-experts model: ${esc(totalStr)} parameters in total, but only about ${esc(fmtParams(active))}B are used for each word — that is why big MoE models can run on small hardware. `;
                } else {
                    text += `<strong>${esc(name)}</strong> is a dense model: all ${esc(totalStr)} parameters are used for every word. `;
                }
            }
            if (quant) {
                text += `The ${esc(quant === 'GGUF' ? 'default' : quant)} file is <strong>${esc(fmtGB(weight))} GB</strong> on disk.`;
            }
            return text;
        }

        function speedWord(value) {
            if (value >= 20) return 'fast, good for real-time chat';
            if (value >= 8) return 'usable for everyday chat';
            if (value >= 3) return 'slow but usable for short answers';
            return 'very slow, replies will take a while';
        }

        function plainVerdict(result) {
            const speed = result.decodeTokS;
            const speedLine = speed > 0
                ? ` Expect about ${fmtSpeed(speed)} tokens per second (${speedWord(speed)}).`
                : '';
            if (result.weightGB <= 0) {
                return {
                    badge: 'PICK A MODEL', tone: 'bad', headline: 'Pick a model to check',
                    line: 'Choose a model and a format above and we will tell you right away whether your PC can run it.'
                };
            }
            if (!result.storageFeasible) {
                return {
                    badge: 'NO', tone: 'bad', headline: 'No — not enough free disk space',
                    line: `The ${fmtGB(result.weightGB)} GB file will not fit on your SSD. Free up ${fmtGB(result.storageShortfall)} GB, or pick a smaller format.`
                };
            }
            if (result.vramShortfall > 0 || (result.placement === 'gpu' && result.vram <= 0)) {
                return {
                    badge: 'NO', tone: 'bad', headline: 'No — it does not fit in your GPU memory',
                    line: `This setup keeps everything on the GPU, which needs ${fmtGB(result.weightGB + result.kvGB)} GB. Switch Placement to Auto (in Advanced) to use your RAM and SSD as well.`
                };
            }
            if (result.kvOverflow > 0) {
                return {
                    badge: 'NO', tone: 'bad', headline: 'No — the context length is too long for your RAM',
                    line: `Keeping ${formatContext(result.input.context)} tokens of context needs ${fmtGB(result.kvGB)} GB of cache, which is ${fmtGB(result.kvOverflow)} GB more than your usable RAM. Shorten the context in Advanced or add RAM.`
                };
            }
            const streaming = result.ssdW > 0.01;
            if (streaming && !result.isMoE) {
                return {
                    badge: 'YES, BUT SLOW', tone: 'warn', headline: 'Yes, but it will be painfully slow',
                    line: `This is a dense model, so it has to read all ${fmtGB(result.weightGB)} GB from your SSD for every single word.${speedLine} A smaller format, more RAM, or a mixture-of-experts model will feel much better.`
                };
            }
            if (streaming) {
                let where = 'RAM and VRAM';
                if (result.placement === 'unified') where = 'unified memory';
                else if (result.placement === 'cpu' || result.vram <= 0) where = 'RAM';
                return {
                    badge: 'YES', tone: 'good', headline: 'Yes — it will run on your PC',
                    line: `It is too big to sit fully in your ${where === 'RAM and VRAM' ? 'memory' : where}, so about ${fmtGB(result.ssdW)} GB streams from your SSD while the rest stays in ${where}.${speedLine}`
                };
            }
            if (result.placement === 'unified') {
                return {
                    badge: 'YES', tone: 'good', headline: 'Yes — it runs comfortably',
                    line: `Everything fits in your ${result.ram} GB of unified memory, with nothing streamed from the SSD.${speedLine}`
                };
            }
            if (result.placement === 'cpu' || result.vram <= 0) {
                return {
                    badge: 'YES', tone: 'good', headline: 'Yes — it runs from your RAM (CPU)',
                    line: `The model and its context cache fit in system RAM, with nothing streamed from the SSD.${speedLine}`
                };
            }
            if (result.vramW > 0.01 && result.ramW <= 0.01) {
                return {
                    badge: 'YES', tone: 'good', headline: 'Yes — it runs comfortably on your GPU',
                    line: `The whole model and its context cache fit in your ${result.vram} GB of GPU memory.${speedLine}`
                };
            }
            return {
                badge: 'YES', tone: 'good', headline: 'Yes — it runs on your PC',
                line: `It fits in your RAM and GPU memory together, with nothing streamed from the SSD.${speedLine}`
            };
        }

        function applyPreset(id) {
            const preset = MODEL_PRESETS[id];
            if (!preset) return;
            els.modelPreset.value = id;
            if (!preset.custom) {
                els.totalParams.value = String(preset.total);
                els.activeParams.value = String(preset.active);
                els.quant.value = preset.quant;
                els.weightGB.value = String(preset.weightGB);
                markWeightAuto(false);
                els.kvProfile.value = preset.kvProfile;
                els.kvBytes.value = String(preset.kvBytes);
                setContext(preset.context);
                simpleState = { kind: 'preset', presetId: id };
                els.simpleModel.value = `preset:${id}`;
                populatePresetQuants(id);
            } else {
                simpleState = { kind: 'custom' };
                els.simpleModel.value = 'custom';
                populateGenericQuants(num(els.totalParams.value, 0));
            }
            els.presetChips.forEach((chip) => {
                chip.classList.toggle('active', chip.dataset.modelPreset === id);
                chip.setAttribute('aria-pressed', chip.dataset.modelPreset === id ? 'true' : 'false');
            });
            updateKvNote();
            recalc();
        }

        function applyScenario(id) {
            const scenario = SCENARIOS[id];
            if (!scenario) return;
            els.placement.value = scenario.placement;
            els.gpu.value = scenario.gpu;
            els.vram.value = String(scenario.vram);
            els.gpuBw.value = String(scenario.gpuBw);
            els.ram.value = String(scenario.ram);
            els.ramBw.value = String(scenario.ramBw);
            els.ssd.value = scenario.ssd;
            els.ssdFree.value = String(scenario.ssdFree);
            els.scenarioButtons.forEach((btn) => {
                btn.classList.toggle('active', btn.dataset.scenario === id);
                btn.setAttribute('aria-pressed', btn.dataset.scenario === id ? 'true' : 'false');
            });
            recalc();
        }

        function updateKvNote() {
            const profile = KV_PROFILES[els.kvProfile.value] || KV_PROFILES['csa2-fp4'];
            els.kvNote.textContent = profile.note;
            if (profile.fixedGB != null) {
                els.kvBytes.value = '0';
                els.kvBytes.readOnly = true;
                els.kvBytes.title = 'Linear / hybrid attention uses a fixed-size state; bytes per token does not apply.';
            } else {
                els.kvBytes.readOnly = false;
                els.kvBytes.removeAttribute('title');
            }
        }

        function readInputs() {
            const kvProfileId = els.kvProfile.value;
            const profile = KV_PROFILES[kvProfileId] || KV_PROFILES['csa2-fp4'];
            return {
                totalParams: num(els.totalParams.value, 0),
                activeParams: num(els.activeParams.value, 0),
                weightGB: num(els.weightGB.value, 0),
                context: num(els.context.value, 8192),
                kvProfile: kvProfileId,
                kvBytes: num(els.kvBytes.value, profile.bytesPerToken || 0),
                placement: els.placement.value,
                vram: num(els.vram.value, 0),
                gpuBW: num(els.gpuBw.value, 0),
                ram: num(els.ram.value, 0),
                ramBW: num(els.ramBw.value, 0),
                ssdRead: (SSD_PRESETS[els.ssd.value] || SSD_PRESETS.pcie4).read,
                freeSSD: num(els.ssdFree.value, 0)
            };
        }

        function render(result, input) {
            const ctxLabel = formatContext(result.input.context);
            const plain = plainVerdict(result);
            const modelName = modelLabel();
            const quantName = els.simpleQuant.value || els.quant.value;

            // Verdict — plain answer first, technical detail underneath
            els.verdict.innerHTML = `
                <div class="verdict-top">
                    <span class="verdict-badge ${plain.tone}">${esc(plain.badge)}</span>
                    <span class="verdict-model">${esc(modelName)}${quantName ? ` · ${esc(quantName === 'GGUF' ? 'Default build' : quantName)}` : ''}</span>
                </div>
                <h3>${esc(plain.headline)}</h3>
                <p class="verdict-plain">${esc(plain.line)}</p>
                <p class="verdict-detail">${esc(result.detail)}</p>
            `;

            if (els.weightTotal) els.weightTotal.textContent = `${fmtGB(result.weightGB)} GB total`;
            if (els.simpleNote) els.simpleNote.innerHTML = describeSimple();
            if (els.simpleQuantHint) {
                els.simpleQuantHint.textContent = `${quantName === 'GGUF' ? 'Default build' : quantName} · ${fmtGB(result.weightGB)} GB download. Smaller formats use less memory and lose a little quality.`;
            }

            // KPI: VRAM
            if (result.vram > 0) {
                els.kpiVramTag.textContent = `${result.vram} GB`;
                els.kpiVram.textContent = `${fmtGB(result.usedVRAM)} / ${result.vram} GB`;
                els.meterVram.style.width = `${clamp((result.usedVRAM / result.vram) * 100, 0, 100)}%`;
                if (result.vramShortfall > 0) {
                    els.kpiVramNote.textContent = `Short by ${fmtGB(result.vramShortfall)} GB — GPU-only placement cannot fit.`;
                } else if (result.placement === 'cpu') {
                    els.kpiVramNote.textContent = 'CPU-only placement — GPU is not used.';
                } else {
                    const kvPart = result.kvTier === 'vram' ? `weights ${fmtGB(result.vramW)} GB + KV ${fmtGB(result.kvGB)} GB` : `weights ${fmtGB(result.vramW)} GB`;
                    els.kpiVramNote.textContent = `${kvPart}; ${fmtGB(result.vramReserve)} GB reserved for display + runtime.`;
                }
            } else {
                els.kpiVramTag.textContent = '0 GB';
                els.kpiVram.textContent = 'No GPU';
                els.meterVram.style.width = '0%';
                els.kpiVramNote.textContent = result.placement === 'unified'
                    ? 'Unified memory: the RAM pool below is shared with the GPU.'
                    : 'CPU-only: weights and KV cache live in system RAM.';
            }

            // KPI: RAM (weights + KV only; the OS/runtime reserve is shown in the note)
            const ramLoad = result.ramW + (result.kvTier === 'ram' ? result.kvGB : 0);
            els.kpiRamTag.textContent = `${result.ram} GB`;
            els.kpiRam.textContent = `${fmtGB(ramLoad)} / ${result.ram} GB`;
            els.meterRam.style.width = `${clamp((ramLoad / Math.max(1, result.ram)) * 100, 0, 100)}%`;
            if (result.placement === 'unified') {
                els.kpiRamNote.textContent = `Unified pool: weights ${fmtGB(result.ramW)} GB + KV ${fmtGB(result.kvGB)} GB; ${fmtGB(result.osReserve)} GB reserved for the OS.`;
            } else if (result.kvOverflow > 0) {
                els.kpiRamNote.textContent = `KV cache overflows usable RAM by ${fmtGB(result.kvOverflow)} GB.`;
            } else {
                const kvPart = result.kvTier === 'ram' ? ` + KV ${fmtGB(result.kvGB)} GB` : '';
                els.kpiRamNote.textContent = `weights ${fmtGB(result.ramW)} GB${kvPart}; ${fmtGB(result.osReserve)} GB reserved for OS + apps.`;
            }

            // KPI: SSD
            els.kpiSsdTag.textContent = `${fmtGB(result.weightGB)} GB model`;
            els.kpiSsd.textContent = result.ssdW > 0.01
                ? `${fmtGB(result.ssdW)} GB streamed`
                : (result.storageFeasible ? 'No streaming' : 'Not enough space');
            els.meterSsd.style.width = `${clamp((result.weightGB / Math.max(1, result.freeSSD)) * 100, 0, 100)}%`;
            if (!result.storageFeasible) {
                els.kpiSsdNote.textContent = `Needs ${fmtGB(result.weightGB)} GB free — short by ${fmtGB(result.storageShortfall)} GB.`;
            } else if (result.ssdW > 0.01) {
                els.kpiSsdNote.textContent = `${fmtGB(result.weightGB)} GB file · ~${fmtGB(result.ssdActiveGB)} GB read per token · ${result.ssdRead} GB/s class.`;
            } else {
                els.kpiSsdNote.textContent = `${fmtGB(result.weightGB)} GB file stored on disk; nothing streamed during decode.`;
            }

            // KPI: KV cache
            if (els.kvSize) {
                els.kvSize.textContent = `${fmtGB(result.kvGB)} GB`;
            }
            if (result.kvFixed) {
                els.kpiKvTag.textContent = 'fixed state';
                els.kpiKv.textContent = `${fmtGB(result.kvGB)} GB`;
                els.kpiKvNote.textContent = `Linear / hybrid attention at ${ctxLabel} tokens — cache does not grow with context.`;
            } else {
                const bpt = result.kvBytesPerToken >= 1000
                    ? `${(result.kvBytesPerToken / 1024).toFixed(1)} KB/token`
                    : `${Math.round(result.kvBytesPerToken)} B/token`;
                els.kpiKvTag.textContent = bpt;
                els.kpiKv.textContent = `${fmtGB(result.kvGB)} GB`;
                const ratio = result.kvRatio;
                const compare = Number.isFinite(ratio) && ratio >= 1.5
                    ? `~${ratio >= 100 ? Math.round(ratio) : ratio.toFixed(1)}× smaller than BF16 MHA at ${ctxLabel}.`
                    : (ratio < 1 ? 'Larger than the legacy BF16 MHA baseline at this context.' : 'Comparable to the legacy BF16 MHA baseline.');
                els.kpiKvNote.textContent = `at ${ctxLabel} tokens · ${compare}`;
            }

            // Placement bar
            const totalW = result.weightGB;
            if (totalW > 0) {
                const segs = [
                    { key: 'vram', label: 'VRAM', gb: result.vramW },
                    { key: 'ram', label: 'RAM', gb: result.ramW },
                    { key: 'ssd', label: 'NVMe SSD', gb: result.ssdW }
                ];
                els.stackBar.innerHTML = segs
                    .filter((s) => s.gb > 0.01)
                    .map((s) => `<span class="stack-seg ${s.key}" style="width:${(s.gb / totalW) * 100}%" title="${s.label}: ${fmtGB(s.gb)} GB"></span>`)
                    .join('');
                els.legend.innerHTML = segs
                    .filter((s) => s.gb > 0.01)
                    .map((s) => `<span class="legend-item"><i class="dot ${s.key}"></i>${s.label} <strong>${fmtGB(s.gb)} GB</strong> <em>${Math.round((s.gb / totalW) * 100)}%</em></span>`)
                    .join('');
            } else {
                els.stackBar.innerHTML = '';
                els.legend.innerHTML = '';
            }

            // Speed
            if (result.decodeTokS > 0) {
                els.speed.textContent = `~${fmtSpeed(result.decodeTokS)} tok/s`;
                const rangeLow = result.decodeTokS * 0.6;
                const rangeHigh = result.decodeTokS * 1.6;
                els.speedNote.textContent = `Single-stream decode estimate: ${fmtSpeed(rangeLow)}–${fmtSpeed(rangeHigh)} tok/s (±40%). Bottleneck: ${result.bottleneck}. Active weights read per token: ${fmtGB(result.activeWeightGB)} GB.`;
            } else if (!result.feasible) {
                els.speed.textContent = '—';
                els.speedNote.textContent = 'Decode estimate unavailable until the memory plan fits.';
            } else {
                els.speed.textContent = '—';
                els.speedNote.textContent = 'Add hardware bandwidth (GPU / RAM / SSD) to estimate decode speed.';
            }

            // Advice
            if (result.advice.length) {
                els.advice.innerHTML = `
                    <h4>What to change</h4>
                    <ul>${result.advice.map((tip) => `<li>${tip}</li>`).join('')}</ul>
                `;
            } else {
                els.advice.innerHTML = '';
            }

            // Keep the slider in sync with typed context values.
            els.contextRange.value = String(contextToSlider(result.input.context));
            els.context.dataset.lastContext = String(result.input.context);
        }

        function recalc() {
            const input = readInputs();
            const result = calculate(input);
            syncSimpleControls();
            render(result, input);
            // Presets and scenarios set select values programmatically; keep the
            // custom dropdown labels in sync with the underlying selects.
            syncEnhancedSelects();
        }

        // ---- Event wiring ---------------------------------------------------
        els.simpleModel.addEventListener('change', () => applySimpleModel(els.simpleModel.value));
        els.simpleQuant.addEventListener('change', () => applySimpleQuant(els.simpleQuant.value));
        els.simpleVram.addEventListener('change', () => applySimpleVram(els.simpleVram.value));
        els.simpleRam.addEventListener('change', () => applySimpleRam(els.simpleRam.value));
        window.addEventListener('gguf:models-ready', loadCatalogModels);
        loadCatalogModels();

        els.modelPreset.addEventListener('change', () => applyPreset(els.modelPreset.value));
        els.presetChips.forEach((chip) => {
            chip.addEventListener('click', () => applyPreset(chip.dataset.modelPreset));
        });

        els.totalParams.addEventListener('input', () => {
            setSimpleCustom();
            setWeightFromQuant();
            recalc();
        });
        els.quant.addEventListener('change', () => {
            setWeightFromQuant();
            recalc();
        });
        els.weightGB.addEventListener('input', () => {
            setSimpleCustom();
            markWeightAuto(false);
            recalc();
        });
        els.activeParams.addEventListener('input', () => {
            setSimpleCustom();
            recalc();
        });

        els.contextRange.addEventListener('input', () => {
            setContext(sliderToContext(els.contextRange.value), false);
            recalc();
        });
        els.context.addEventListener('input', () => {
            recalc();
        });
        els.context.addEventListener('blur', () => {
            setContext(els.context.value, false);
            recalc();
        });
        els.contextChips.forEach((chip) => {
            chip.addEventListener('click', () => {
                setContext(chip.dataset.ctx, false);
                recalc();
            });
        });

        els.kvProfile.addEventListener('change', () => {
            const profile = KV_PROFILES[els.kvProfile.value];
            if (profile && profile.bytesPerToken != null) {
                els.kvBytes.value = String(profile.bytesPerToken);
            }
            updateKvNote();
            recalc();
        });
        els.kvBytes.addEventListener('input', () => {
            const profile = KV_PROFILES[els.kvProfile.value];
            if (profile && profile.fixedGB == null) {
                els.kvProfile.value = 'custom';
                updateKvNote();
                els.kvBytes.value = els.kvBytes.value;
            }
            recalc();
        });

        els.gpu.addEventListener('change', () => {
            const preset = GPU_PRESETS[els.gpu.value];
            if (preset && els.gpu.value !== 'custom') {
                els.vram.value = String(preset.vram);
                els.gpuBw.value = String(preset.bw);
            }
            recalc();
        });
        [els.vram, els.gpuBw].forEach((input) => {
            input.addEventListener('input', () => {
                els.gpu.value = 'custom';
                recalc();
            });
        });
        els.ram.addEventListener('change', recalc);
        els.ramBw.addEventListener('input', recalc);
        els.ssd.addEventListener('change', recalc);
        els.ssdFree.addEventListener('input', recalc);
        els.placement.addEventListener('change', recalc);

        els.scenarioButtons.forEach((btn) => {
            btn.addEventListener('click', () => applyScenario(btn.dataset.scenario));
        });

        // Initial state: the headline scenario — 100B+ MoE, 1M context, 8 GB VRAM.
        applyPreset('deepseek-v4.1-flash');
        applyScenario('mainstream');
    }

    function initHomeUX() {
        // Scroll a section to the top of the viewport, compensating for the sticky
        // header. The promo banner stays in normal flow (it never collapses), so
        // it does not change the target's document position while scrolling.
        const scrollToTarget = (target) => {
            if (!target) return;
            const header = document.querySelector('.premium-header');
            const headerH = header ? header.getBoundingClientRect().height : 70;
            const top = target.getBoundingClientRect().top + window.scrollY - headerH - 20;
            window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        };

        // Scroll the catalog into view when a visitor starts typing a search.
        const search = document.getElementById('model-search');
        const catalog = document.getElementById('catalog');
        if (search && catalog) {
            let timer = null;
            search.addEventListener('input', () => {
                clearTimeout(timer);
                timer = setTimeout(() => {
                    if (search.value.trim().length >= 2) {
                        scrollToTarget(catalog);
                    }
                }, 450);
            });
            search.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    scrollToTarget(catalog);
                }
            });
        }

        // Smooth anchor scrolling with sticky-header offset.
        document.querySelectorAll('a[href^="#"]').forEach((link) => {
            link.addEventListener('click', (event) => {
                const id = link.getAttribute('href').slice(1);
                if (!id) return;
                const target = document.getElementById(id);
                if (!target) return;
                event.preventDefault();
                scrollToTarget(target);
                history.replaceState(null, '', `#${id}`);
            });
        });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            initCalculator();
            initHomeUX();
        });
    } else {
        initCalculator();
        initHomeUX();
    }
})(typeof window !== 'undefined' ? window : globalThis);
