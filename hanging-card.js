/**
 * hanging-card.js
 * Production 2D Rigid-Body & Nonlinear Elastic Rubber-Strap Physics Engine
 *
 * Architecture:
 * - Rigid-Body Newton-Euler Dynamics: The ID card is simulated as a uniform rectangular
 *   rigid body around its Center of Mass (COM) with Parallel-Axis-consistent inertia.
 * - Nonlinear Hyperelastic Rubber Lanyard: Soft initial stretch with progressive stiffening
 *   and critical-scaled axial damping, attached strictly to the card's punch slot.
 * - C1-Continuous Catenary Sag: Smoothly transitions between slack gravitational sag and
 *   taut/stretched ribbon with Poisson-effect width thinning and normal-offset edges.
 * - Fixed-Timestep Accumulator (120 Hz) + Sleep/Wake Idle Optimization (0% idle CPU).
 */

(function () {
    'use strict';

    function initHangingCard() {
        const heroSection = document.getElementById('about');
        const container = document.getElementById('hero-hanging-card-wrapper');
        const canvas = document.getElementById('hero-lanyard-canvas');
        const cardEl = document.getElementById('hero-hanging-card');
        const cardCompanyLabel = document.getElementById('hero-card-company-label');
        const cardFrontFace = document.getElementById('hero-card-front');
        const cardBackFace = document.getElementById('hero-card-back');
        const qrLinkEl = document.getElementById('hero-card-qr-link');
        const qrCanvasEl = document.getElementById('hero-card-qr-canvas');

        // Configurable LinkedIn URL (kept in sync with portfolio profile)
        const LINKEDIN_PROFILE_URL = 'https://www.linkedin.com/in/sagnik-chakraborty-0ab433364/';
        const CLICK_DRAG_THRESHOLD = 6;    // Max pointer travel (px) to treat interaction as click vs drag

        // Inline Ribbon Editor Elements
        const editorEl = document.getElementById('ribbon-company-editor');
        const editorInput = document.getElementById('ribbon-company-input');
        const editorSubmit = document.getElementById('ribbon-company-submit');
        const hoverHint = document.getElementById('hero-ribbon-hover-hint');

        if (!heroSection || !container || !canvas || !cardEl) {
            console.warn('[HangingCard] Required DOM elements not found.');
            return;
        }

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        // ================= TUNABLE PHYSICS CONSTANTS =================
        const FIXED_DT = 1 / 120;          // 120 Hz fixed physics step (refresh-rate independent)
        const SUBSTEPS = 2;                // 240 Hz effective integration for stiff rubber stability
        const MAX_FRAME_DT = 0.05;         // Clamp frame delta to prevent tab-switch jumps

        const MASS = 1.0;                  // Normalized card mass
        const GRAVITY = 1150;              // px/s²
        const BASE_STIFFNESS = 135;        // Initial soft rubber stiffness (N/px equiv)
        const STIFFNESS_QUAD = 1.45;       // Progressive nonlinear rubber hardening
        const STIFFNESS_CUBIC = 0.9;       // High-stretch hyperelastic resistance
        const MAX_STRETCH_RATIO = 3.2;     // Soft asymptotic ceiling (3.2x rest length)
        const STRAP_DAMPING_RATIO = 0.48;  // Axial damping ratio (~0.35-0.55 for snappy rubber recoil)
        const MAX_STRAP_FORCE = 26000;     // Safety force cap to prevent numerical spikes

        const LINEAR_AIR_DRAG = 1.35;      // Air resistance on COM velocity
        const ANGULAR_DAMPING = 3.8;       // Rotational damping around COM
        const MAX_ANGULAR_VEL = 16;        // rad/s cap to prevent unrealistic helicopter spinning

        const POINTER_STIFFNESS = 340;     // Spring constant pulling grabbed point to pointer
        const POINTER_DAMPING = 26;        // Pointer spring damping (prevents cursor jitter)
        const MAX_POINTER_FORCE = 22000;   // Cap pointer impulse on ultra-fast flicks

        const SLEEP_TIME_THRESHOLD = 0.25; // Seconds of near-zero energy before sleeping
        const CANVAS_BOTTOM_BLEED = 360;   // Extra canvas height below hero for deep pulls
        const CURVE_SEGMENTS = 16;         // Tessellation count for smooth catenary ribbon

        // ================= RESPONSIVE DIMENSIONS =================
        let dpr = window.devicePixelRatio || 1;
        let isMobile = window.innerWidth < 1024;
        let cardWidth = isMobile ? 155 : 180;
        let cardHeight = isMobile ? 236 : 272;
        let lanyardLength = isMobile ? 130 : 200;
        let naturalLength = Math.max(40, lanyardLength - (MASS * GRAVITY) / BASE_STIFFNESS);
        let strapWidth = isMobile ? 26 : 32;
        let slotOffset = isMobile ? 16 : 18; // Distance from top edge of card to punch slot
        let comFromSlot = cardHeight * 0.5 - slotOffset;
        let inertiaCom = (MASS / 12) * (cardWidth * cardWidth + cardHeight * cardHeight);

        let anchorX = 0;
        let anchorY = 64;
        let canvasWidth = 0;
        let canvasHeight = 0;

        // ================= RIGID-BODY STATE (COM + ANGLE) =================
        let comPos = { x: 0, y: 0 };
        let comVel = { x: 0, y: 0 };
        let cardAngle = 0;                 // Radians (positive = clockwise in screen space)
        let cardAngularVel = 0;            // rad/s

        // Pre-allocated scratch buffers (zero GC allocation in loop)
        const slotPos = { x: 0, y: 0 };
        const curvePts = new Array(CURVE_SEGMENTS + 1);
        const leftPts = new Array(CURVE_SEGMENTS + 1);
        const rightPts = new Array(CURVE_SEGMENTS + 1);
        for (let i = 0; i <= CURVE_SEGMENTS; i++) {
            curvePts[i] = { x: 0, y: 0 };
            leftPts[i] = { x: 0, y: 0 };
            rightPts[i] = { x: 0, y: 0 };
        }

        // ================= LOOP & INTERACTION STATE =================
        let animFrameId = null;
        let lastFrameTime = 0;
        let accumulator = 0;
        let sleepTimer = 0;
        let isSleeping = false;
        let isHeroVisible = true;
        let isInitialized = false;

        let isDragging = false;
        let activePointerId = null;
        let isFlipped = false;
        let startedOnQrLink = false;
        let suppressNextQrClick = false;
        let maxPointerTravel = 0;
        const pointerDownScreen = { x: 0, y: 0 };
        const dragPointer = { x: 0, y: 0 };
        const grabLocalCom = { x: 0, y: 0 }; // Grab point in card-local coords relative to COM

        // ================= ZERO-DEPENDENCY ISO-18004 QR GENERATOR =================
        function generateQRMatrix(text) {
            const bytes = [];
            for (let i = 0; i < text.length; i++) {
                const code = text.charCodeAt(i);
                if (code < 0x80) bytes.push(code);
                else if (code < 0x800) {
                    bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
                } else {
                    bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
                }
            }

            // ECC Level M specs for Versions 1..6: [size, dataBytesPerBlock, eccBytesPerBlock, numBlocks, alignmentCoords]
            const SPECS = [
                null,
                [21, 16, 10, 1, []],
                [25, 28, 16, 1, [6, 18]],
                [29, 44, 26, 1, [6, 22]],
                [33, 32, 18, 2, [6, 26]],
                [37, 43, 24, 2, [6, 30]],
                [41, 27, 16, 4, [6, 34]]
            ];

            let ver = 1;
            while (ver <= 6) {
                const totalData = SPECS[ver][1] * SPECS[ver][3];
                if (bytes.length + 2 <= totalData) break;
                ver++;
            }
            if (ver > 6) return null;

            const [size, dataPerBlock, eccPerBlock, numBlocks, alignCoords] = SPECS[ver];
            const totalData = dataPerBlock * numBlocks;

            // Encode Byte mode bit stream
            const bits = [];
            const pushBits = (val, len) => {
                for (let b = len - 1; b >= 0; b--) bits.push((val >> b) & 1);
            };
            pushBits(0b0100, 4); // Byte mode indicator
            pushBits(bytes.length, 8);
            for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
            const maxBits = totalData * 8;
            for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
            while (bits.length % 8 !== 0) bits.push(0);
            const padBytes = [0xec, 0x11];
            let pIdx = 0;
            while (bits.length < maxBits) {
                pushBits(padBytes[pIdx % 2], 8);
                pIdx++;
            }

            const dataCodewords = [];
            for (let i = 0; i < bits.length; i += 8) {
                let v = 0;
                for (let b = 0; b < 8; b++) v = (v << 1) | bits[i + b];
                dataCodewords.push(v);
            }

            // GF(256) arithmetic (primitive poly 0x11d)
            const gfExp = new Uint8Array(512);
            const gfLog = new Uint8Array(256);
            let x = 1;
            for (let i = 0; i < 255; i++) {
                gfExp[i] = x;
                gfLog[x] = i;
                x <<= 1;
                if (x & 0x100) x ^= 0x11d;
            }
            for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255];
            const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : gfExp[gfLog[a] + gfLog[b]];

            // Generator polynomial for eccPerBlock
            let gen = [1];
            for (let i = 0; i < eccPerBlock; i++) {
                const next = new Array(gen.length + 1).fill(0);
                for (let j = 0; j < gen.length; j++) {
                    next[j] ^= gen[j];
                    next[j + 1] ^= gfMul(gen[j], gfExp[i]);
                }
                gen = next;
            }

            const dataBlocks = [];
            const eccBlocks = [];
            for (let b = 0; b < numBlocks; b++) {
                const block = dataCodewords.slice(b * dataPerBlock, (b + 1) * dataPerBlock);
                dataBlocks.push(block);
                const msg = block.concat(new Array(eccPerBlock).fill(0));
                for (let i = 0; i < block.length; i++) {
                    const coef = msg[i];
                    if (coef !== 0) {
                        for (let j = 0; j < gen.length; j++) {
                            msg[i + j] ^= gfMul(gen[j], coef);
                        }
                    }
                }
                eccBlocks.push(msg.slice(block.length));
            }

            const finalCodewords = [];
            for (let i = 0; i < dataPerBlock; i++) {
                for (let b = 0; b < numBlocks; b++) finalCodewords.push(dataBlocks[b][i]);
            }
            for (let i = 0; i < eccPerBlock; i++) {
                for (let b = 0; b < numBlocks; b++) finalCodewords.push(eccBlocks[b][i]);
            }

            // Build matrix & function mask
            const mat = Array.from({ length: size }, () => new Int8Array(size));
            const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
            const setFunc = (r, c, val) => {
                if (r >= 0 && r < size && c >= 0 && c < size) {
                    mat[r][c] = val ? 1 : 0;
                    isFunc[r][c] = 1;
                }
            };

            const drawFinder = (top, left) => {
                for (let dr = -1; dr <= 7; dr++) {
                    for (let dc = -1; dc <= 7; dc++) {
                        const r = top + dr, c = left + dc;
                        if (r < 0 || r >= size || c < 0 || c >= size) continue;
                        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
                        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
                        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
                        setFunc(r, c, inOuter && (onBorder || inCore));
                    }
                }
            };
            drawFinder(0, 0);
            drawFinder(0, size - 7);
            drawFinder(size - 7, 0);

            for (let i = 8; i < size - 8; i++) {
                setFunc(6, i, i % 2 === 0);
                setFunc(i, 6, i % 2 === 0);
            }
            setFunc(size - 8, 8, 1);

            for (let i = 0; i < alignCoords.length; i++) {
                for (let j = 0; j < alignCoords.length; j++) {
                    const ar = alignCoords[i], ac = alignCoords[j];
                    if (isFunc[ar][ac]) continue;
                    for (let dr = -2; dr <= 2; dr++) {
                        for (let dc = -2; dc <= 2; dc++) {
                            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
                            setFunc(ar + dr, ac + dc, dark);
                        }
                    }
                }
            }

            // Reserve format info cells
            for (let i = 0; i < 9; i++) {
                if (i !== 6) {
                    isFunc[8][i] = 1;
                    isFunc[i][8] = 1;
                }
            }
            for (let i = 0; i < 8; i++) {
                isFunc[8][size - 1 - i] = 1;
                if (i < 7) isFunc[size - 1 - i][8] = 1;
            }

            // Place data bits in zig-zag
            const bitStream = [];
            for (let i = 0; i < finalCodewords.length; i++) pushBits(finalCodewords[i], 8);
            let bIdx = 0;
            let upward = true;
            for (let col = size - 1; col >= 1; col -= 2) {
                if (col === 6) col--;
                for (let step = 0; step < size; step++) {
                    const r = upward ? (size - 1 - step) : step;
                    for (let cOff = 0; cOff < 2; cOff++) {
                        const c = col - cOff;
                        if (!isFunc[r][c]) {
                            mat[r][c] = bIdx < bitStream.length ? bitStream[bIdx++] : 0;
                        }
                    }
                }
                upward = !upward;
            }

            const applyMaskAndFormat = (grid, maskId) => {
                for (let r = 0; r < size; r++) {
                    for (let c = 0; c < size; c++) {
                        if (isFunc[r][c]) continue;
                        let inv = false;
                        if (maskId === 0) inv = (r + c) % 2 === 0;
                        else if (maskId === 1) inv = r % 2 === 0;
                        else if (maskId === 2) inv = c % 3 === 0;
                        else if (maskId === 3) inv = (r + c) % 3 === 0;
                        else if (maskId === 4) inv = (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
                        else if (maskId === 5) inv = ((r * c) % 2) + ((r * c) % 3) === 0;
                        else if (maskId === 6) inv = (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
                        else if (maskId === 7) inv = (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
                        if (inv) grid[r][c] ^= 1;
                    }
                }
                // Format info for ECC M (00) + maskId (0..7)
                const fmtData = (0b00 << 3) | maskId;
                let rem = fmtData << 10;
                for (let i = 4; i >= 0; i--) {
                    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
                }
                const fmt = ((fmtData << 10) | rem) ^ 0x5412;
                for (let i = 0; i <= 5; i++) {
                    const bit = (fmt >> i) & 1;
                    grid[8][i] = bit;
                    grid[size - 1 - i][8] = bit;
                }
                grid[8][7] = (fmt >> 6) & 1;
                grid[size - 7][8] = (fmt >> 6) & 1;
                grid[8][8] = (fmt >> 7) & 1;
                grid[8][size - 8] = (fmt >> 7) & 1;
                grid[7][8] = (fmt >> 8) & 1;
                grid[8][size - 7] = (fmt >> 8) & 1;
                for (let i = 9; i < 15; i++) {
                    const bit = (fmt >> i) & 1;
                    grid[14 - i][8] = bit;
                    grid[8][size - 15 + i] = bit;
                }
            };

            const scorePenalty = (grid) => {
                let p = 0;
                for (let r = 0; r < size; r++) {
                    let run = 1;
                    for (let c = 1; c < size; c++) {
                        if (grid[r][c] === grid[r][c - 1]) {
                            run++;
                            if (run === 5) p += 3;
                            else if (run > 5) p++;
                        } else run = 1;
                    }
                }
                for (let c = 0; c < size; c++) {
                    let run = 1;
                    for (let r = 1; r < size; r++) {
                        if (grid[r][c] === grid[r - 1][c]) {
                            run++;
                            if (run === 5) p += 3;
                            else if (run > 5) p++;
                        } else run = 1;
                    }
                }
                for (let r = 0; r < size - 1; r++) {
                    for (let c = 0; c < size - 1; c++) {
                        const s = grid[r][c] + grid[r + 1][c] + grid[r][c + 1] + grid[r + 1][c + 1];
                        if (s === 0 || s === 4) p += 3;
                    }
                }
                return p;
            };

            let bestGrid = null;
            let bestScore = Infinity;
            for (let m = 0; m < 8; m++) {
                const candidate = mat.map((row) => new Int8Array(row));
                applyMaskAndFormat(candidate, m);
                const sc = scorePenalty(candidate);
                if (sc < bestScore) {
                    bestScore = sc;
                    bestGrid = candidate;
                }
            }
            return bestGrid;
        }

        function renderLinkedInQR() {
            if (!qrCanvasEl || !qrLinkEl) return;
            qrLinkEl.href = LINKEDIN_PROFILE_URL;
            const matrix = generateQRMatrix(LINKEDIN_PROFILE_URL);
            if (!matrix) return;

            const n = matrix.length;
            const quiet = 2; // Inner quiet zone in modules (plus CSS padding on white container)
            const totalModules = n + quiet * 2;
            const targetCssSize = isMobile ? 96 : 116;
            const scale = Math.max(2, Math.floor((targetCssSize * (window.devicePixelRatio || 1)) / totalModules));
            const pxSize = totalModules * scale;

            qrCanvasEl.width = pxSize;
            qrCanvasEl.height = pxSize;
            const qCtx = qrCanvasEl.getContext('2d');
            if (!qCtx) return;

            qCtx.fillStyle = '#ffffff';
            qCtx.fillRect(0, 0, pxSize, pxSize);
            qCtx.fillStyle = '#111111';
            for (let r = 0; r < n; r++) {
                for (let c = 0; c < n; c++) {
                    if (matrix[r][c]) {
                        qCtx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
                    }
                }
            }
        }

        function setCardFlipped(nextFlipped) {
            isFlipped = Boolean(nextFlipped);
            cardEl.classList.toggle('is-flipped', isFlipped);
            cardEl.setAttribute('aria-pressed', isFlipped ? 'true' : 'false');
            if (cardFrontFace) cardFrontFace.setAttribute('aria-hidden', isFlipped ? 'true' : 'false');
            if (cardBackFace) cardBackFace.setAttribute('aria-hidden', isFlipped ? 'false' : 'true');
            if (qrLinkEl) qrLinkEl.tabIndex = isFlipped ? 0 : -1;
        }

        function toggleCardFlip() {
            setCardFlipped(!isFlipped);
        }

        let isHoveringCard = false;
        let glareRafId = null;
        const DEFAULT_GLARE = { x: 32, y: 24, opacity: 0.6 };
        const currentGlare = { x: DEFAULT_GLARE.x, y: DEFAULT_GLARE.y, opacity: DEFAULT_GLARE.opacity };
        const targetGlare = { x: DEFAULT_GLARE.x, y: DEFAULT_GLARE.y, opacity: DEFAULT_GLARE.opacity };
        const prefersReducedMotion = Boolean(
            typeof window !== 'undefined' &&
            window.matchMedia &&
            window.matchMedia('(prefers-reduced-motion: reduce)').matches
        );

        // Recruiter Company Name State
        let recruiterCompanyName = '';
        try {
            recruiterCompanyName = localStorage.getItem('portfolio_recruiter_company') || '';
        } catch (_) {}

        // ================= GEOMETRY HELPERS =================
        function updateSlotFromCom() {
            const sinA = Math.sin(cardAngle);
            const cosA = Math.cos(cardAngle);
            // Local (0, -comFromSlot) rotated by cardAngle
            slotPos.x = comPos.x + comFromSlot * sinA;
            slotPos.y = comPos.y - comFromSlot * cosA;
        }

        function setComFromRestSlot(sx, sy) {
            cardAngle = 0;
            cardAngularVel = 0;
            comPos.x = sx;
            comPos.y = sy + comFromSlot;
            comVel.x = 0;
            comVel.y = 0;
            updateSlotFromCom();
        }

        function sanitizeState() {
            if (
                !Number.isFinite(comPos.x) ||
                !Number.isFinite(comPos.y) ||
                !Number.isFinite(comVel.x) ||
                !Number.isFinite(comVel.y) ||
                !Number.isFinite(cardAngle) ||
                !Number.isFinite(cardAngularVel)
            ) {
                setComFromRestSlot(anchorX, anchorY + lanyardLength);
            }
        }

        function getOptimalAnchorX(width) {
            if (width < 1024) {
                return Math.round(width / 2);
            }
            const videoRightEdge = Math.min((width / 2) + 360, width - 260);
            const rightMargin = width - 40;
            const optimalX = Math.round((videoRightEdge + rightMargin) / 2);
            return Math.max(optimalX, width - 220);
        }

        function updateDimensions(resetToRest = false) {
            const rect = heroSection.getBoundingClientRect();
            const width = Math.max(rect.width, window.innerWidth || 320);
            const height = Math.max(rect.height, 420);

            isMobile = window.innerWidth < 1024;
            cardWidth = isMobile ? 155 : 180;
            cardHeight = isMobile ? 236 : 272;
            lanyardLength = isMobile ? 130 : 200;
            naturalLength = Math.max(40, lanyardLength - (MASS * GRAVITY) / BASE_STIFFNESS);
            strapWidth = isMobile ? 26 : 32;
            slotOffset = isMobile ? 16 : 18;
            comFromSlot = cardHeight * 0.5 - slotOffset;
            inertiaCom = (MASS / 12) * (cardWidth * cardWidth + cardHeight * cardHeight);

            cardEl.style.width = cardWidth + 'px';
            cardEl.style.height = cardHeight + 'px';
            cardEl.style.transformOrigin = `50% ${slotOffset}px`;

            const prevAnchorX = anchorX;
            anchorY = 64;
            anchorX = getOptimalAnchorX(width);

            canvasWidth = width;
            canvasHeight = height + CANVAS_BOTTOM_BLEED;

            dpr = window.devicePixelRatio || 1;
            canvas.width = Math.round(canvasWidth * dpr);
            canvas.height = Math.round(canvasHeight * dpr);
            canvas.style.width = canvasWidth + 'px';
            canvas.style.height = canvasHeight + 'px';
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            if (!isInitialized || resetToRest) {
                setComFromRestSlot(anchorX, anchorY + lanyardLength);
                isInitialized = true;
            } else if (prevAnchorX !== anchorX && !isDragging) {
                comPos.x += (anchorX - prevAnchorX);
                updateSlotFromCom();
            }
        }

        // ================= WAKE / SLEEP CONTROL =================
        function wakePhysics() {
            isSleeping = false;
            sleepTimer = 0;
            if (!animFrameId && (isHeroVisible || isDragging)) {
                lastFrameTime = performance.now();
                accumulator = 0;
                animFrameId = requestAnimationFrame(loop);
            }
        }

        // ================= RECRUITER COMPANY BRANDING =================
        function updateCompanyBranding(name) {
            recruiterCompanyName = (name || '').trim();
            try {
                localStorage.setItem('portfolio_recruiter_company', recruiterCompanyName);
            } catch (_) {}

            if (cardCompanyLabel) {
                if (recruiterCompanyName) {
                    cardCompanyLabel.textContent = recruiterCompanyName.toUpperCase();
                    cardCompanyLabel.style.color = '#A3E635';
                } else {
                    cardCompanyLabel.textContent = 'DIGITAL ID';
                    cardCompanyLabel.style.color = '#A1A1AA';
                }
            }

            render();
        }

        // Branding will be applied after updateDimensions(true) during initialization

        // ================= RIBBON HIT DETECTION & INLINE EDITING =================
        function distToSegment(px, py, ax, ay, bx, by) {
            const dx = bx - ax;
            const dy = by - ay;
            const lenSq = dx * dx + dy * dy;
            if (lenSq < 1e-6) return { dist: Math.hypot(px - ax, py - ay), t: 0 };

            let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
            t = Math.max(0, Math.min(1, t));
            return {
                dist: Math.hypot(px - (ax + t * dx), py - (ay + t * dy)),
                t: t
            };
        }

        function isPointOnRibbon(px, py) {
            updateSlotFromCom();
            const hit = distToSegment(px, py, anchorX, anchorY, slotPos.x, slotPos.y);
            const hitMargin = isMobile ? (strapWidth / 2 + 16) : (strapWidth / 2 + 10);
            return hit.dist <= hitMargin && hit.t >= 0.05 && hit.t <= 0.95;
        }

        function openRibbonEditor(clickX, clickY) {
            if (!editorEl || !editorInput) return;
            updateSlotFromCom();

            const posX = clickX || ((anchorX + slotPos.x) / 2);
            const posY = clickY || ((anchorY + slotPos.y) / 2);

            editorEl.style.left = posX + 'px';
            editorEl.style.top = posY + 'px';
            editorEl.classList.remove('hidden');

            editorInput.value = recruiterCompanyName;
            editorInput.focus();
            editorInput.select();

            if (hoverHint) {
                hoverHint.classList.add('hidden');
            }
        }

        function closeRibbonEditor() {
            if (editorEl) editorEl.classList.add('hidden');
        }

        function onEditorInput(e) {
            updateCompanyBranding(e.target.value);
        }

        function onEditorKeydown(e) {
            if (e.key === 'Enter' || e.key === 'Escape') {
                closeRibbonEditor();
            }
        }

        function onEditorBlur() {
            setTimeout(closeRibbonEditor, 180);
        }

        function onEditorSubmitClick(e) {
            e.stopPropagation();
            closeRibbonEditor();
        }

        if (editorInput) {
            editorInput.addEventListener('input', onEditorInput);
            editorInput.addEventListener('keydown', onEditorKeydown);
            editorInput.addEventListener('blur', onEditorBlur);
        }
        if (editorSubmit) {
            editorSubmit.addEventListener('click', onEditorSubmitClick);
        }

        function onHeroClick(e) {
            if (editorEl && editorEl.contains(e.target)) return;
            if (cardEl && cardEl.contains(e.target)) return;

            const heroRect = heroSection.getBoundingClientRect();
            const px = e.clientX - heroRect.left;
            const py = e.clientY - heroRect.top;

            if (isPointOnRibbon(px, py)) {
                openRibbonEditor(px, py);
            } else {
                closeRibbonEditor();
            }
        }

        function onHeroPointerMove(e) {
            if (isDragging) return;
            if (editorEl && !editorEl.classList.contains('hidden')) return;

            const heroRect = heroSection.getBoundingClientRect();
            const px = e.clientX - heroRect.left;
            const py = e.clientY - heroRect.top;

            if (isPointOnRibbon(px, py)) {
                if (hoverHint) {
                    hoverHint.style.left = px + 'px';
                    hoverHint.style.top = (py - 12) + 'px';
                    hoverHint.classList.remove('hidden');
                }
            } else if (hoverHint) {
                hoverHint.classList.add('hidden');
            }
        }

        heroSection.addEventListener('click', onHeroClick);
        heroSection.addEventListener('pointermove', onHeroPointerMove);

        // ================= POINTER / TOUCH INTERACTION =================
        const dragHint = document.getElementById('hero-card-drag-hint');

        function applyGlareVariables() {
            const streak = Math.max(6, Math.min(94, currentGlare.x * 0.65 + currentGlare.y * 0.35 + cardAngle * 14));
            cardEl.style.setProperty('--glare-x', `${currentGlare.x.toFixed(1)}%`);
            cardEl.style.setProperty('--glare-y', `${currentGlare.y.toFixed(1)}%`);
            cardEl.style.setProperty('--glare-x-back', `${(100 - currentGlare.x).toFixed(1)}%`);
            cardEl.style.setProperty('--streak-pos', `${streak.toFixed(1)}%`);
            cardEl.style.setProperty('--streak-pos-back', `${(100 - streak).toFixed(1)}%`);
            cardEl.style.setProperty('--glare-opacity', currentGlare.opacity.toFixed(2));
        }

        function stepGlare() {
            glareRafId = null;
            if (prefersReducedMotion) {
                currentGlare.x = targetGlare.x;
                currentGlare.y = targetGlare.y;
                currentGlare.opacity = targetGlare.opacity;
                applyGlareVariables();
                return;
            }

            const ease = 0.16;
            const dx = targetGlare.x - currentGlare.x;
            const dy = targetGlare.y - currentGlare.y;
            const dOp = targetGlare.opacity - currentGlare.opacity;

            if (Math.abs(dx) < 0.08 && Math.abs(dy) < 0.08 && Math.abs(dOp) < 0.005) {
                currentGlare.x = targetGlare.x;
                currentGlare.y = targetGlare.y;
                currentGlare.opacity = targetGlare.opacity;
                applyGlareVariables();
                return;
            }

            currentGlare.x += dx * ease;
            currentGlare.y += dy * ease;
            currentGlare.opacity += dOp * ease;
            applyGlareVariables();

            if (!animFrameId) {
                glareRafId = requestAnimationFrame(stepGlare);
            }
        }

        function scheduleGlareUpdate() {
            if (!animFrameId && !glareRafId) {
                glareRafId = requestAnimationFrame(stepGlare);
            }
        }

        function onCardPointerDown(e) {
            if (e.pointerType === 'mouse' && e.button !== 0) return;

            startedOnQrLink = Boolean(isFlipped && qrLinkEl && qrLinkEl.contains(e.target));
            suppressNextQrClick = false;
            maxPointerTravel = 0;
            pointerDownScreen.x = e.clientX;
            pointerDownScreen.y = e.clientY;

            e.preventDefault();
            closeRibbonEditor();

            isDragging = true;
            activePointerId = e.pointerId;
            cardEl.style.cursor = 'grabbing';

            if (dragHint) {
                dragHint.style.opacity = '0';
            }

            const heroRect = heroSection.getBoundingClientRect();
            dragPointer.x = e.clientX - heroRect.left;
            dragPointer.y = e.clientY - heroRect.top;

            // Preserve exact grab offset in card-local space relative to COM
            const dx = dragPointer.x - comPos.x;
            const dy = dragPointer.y - comPos.y;
            const cosA = Math.cos(-cardAngle);
            const sinA = Math.sin(-cardAngle);
            grabLocalCom.x = dx * cosA - dy * sinA;
            grabLocalCom.y = dx * sinA + dy * cosA;

            wakePhysics();
        }

        function onWindowPointerMove(e) {
            if (!isDragging) return;
            if (activePointerId !== null && e.pointerId !== activePointerId) return;

            const travel = Math.hypot(e.clientX - pointerDownScreen.x, e.clientY - pointerDownScreen.y);
            if (travel > maxPointerTravel) {
                maxPointerTravel = travel;
            }
            if (maxPointerTravel > CLICK_DRAG_THRESHOLD) {
                suppressNextQrClick = true;
                try {
                    if (!cardEl.hasPointerCapture(e.pointerId)) {
                        cardEl.setPointerCapture(e.pointerId);
                    }
                } catch (_) {}
            }

            const heroRect = heroSection.getBoundingClientRect();
            dragPointer.x = e.clientX - heroRect.left;
            dragPointer.y = e.clientY - heroRect.top;
        }

        function endDrag(e) {
            if (!isDragging) return;
            if (e && e.pointerId !== undefined && activePointerId !== null && e.pointerId !== activePointerId) {
                return;
            }

            const wasCleanClick = Boolean(e && e.type === 'pointerup' && maxPointerTravel <= CLICK_DRAG_THRESHOLD);
            const clickedQr = startedOnQrLink;

            isDragging = false;
            startedOnQrLink = false;
            const pid = activePointerId;
            activePointerId = null;
            cardEl.style.cursor = 'grab';

            if (pid !== null) {
                try {
                    if (cardEl.hasPointerCapture(pid)) {
                        cardEl.releasePointerCapture(pid);
                    }
                } catch (_) {}
            }

            if (wasCleanClick && !clickedQr) {
                toggleCardFlip();
            }
        }

        function onCardKeydown(e) {
            if (qrLinkEl && document.activeElement === qrLinkEl) return;
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleCardFlip();
            }
        }

        if (qrLinkEl) {
            qrLinkEl.addEventListener('click', (e) => {
                if (suppressNextQrClick) {
                    e.preventDefault();
                    e.stopPropagation();
                    suppressNextQrClick = false;
                }
            });
        }

        function onCardHoverMove(e) {
            if (e.pointerType === 'touch') return;
            const rect = cardEl.getBoundingClientRect();
            if (!rect || rect.width <= 0 || rect.height <= 0) return;

            isHoveringCard = true;
            const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
            targetGlare.x = nx * 100;
            targetGlare.y = ny * 100;
            targetGlare.opacity = 1;
            scheduleGlareUpdate();
        }

        function onCardHoverLeave() {
            isHoveringCard = false;
            targetGlare.x = DEFAULT_GLARE.x;
            targetGlare.y = DEFAULT_GLARE.y;
            targetGlare.opacity = DEFAULT_GLARE.opacity;
            scheduleGlareUpdate();
        }

        cardEl.addEventListener('pointerdown', onCardPointerDown);
        cardEl.addEventListener('pointermove', onCardHoverMove, { passive: true });
        cardEl.addEventListener('pointerleave', onCardHoverLeave);
        cardEl.addEventListener('keydown', onCardKeydown);
        cardEl.addEventListener('lostpointercapture', endDrag);
        window.addEventListener('pointermove', onWindowPointerMove, { passive: true });
        window.addEventListener('pointerup', endDrag);
        window.addEventListener('pointercancel', endDrag);
        window.addEventListener('blur', endDrag);

        // ================= RIGID-BODY & NONLINEAR ELASTIC PHYSICS =================
        function computeRubberTension(dist, ux, uy, slotVx, slotVy) {
            const stretch = dist - naturalLength;
            if (stretch <= 0) return { fx: 0, fy: 0 };

            const s = Math.max(0, dist - lanyardLength) / Math.max(lanyardLength, 1);
            // Nonlinear elastomer stiffness: soft initial pull, progressive hardening
            let kEff = BASE_STIFFNESS * (1 + STIFFNESS_QUAD * s + STIFFNESS_CUBIC * s * s);

            // Smooth hyperelastic resistance ramp as extension approaches MAX_STRETCH_RATIO
            const maxStretch = lanyardLength * (MAX_STRETCH_RATIO - 1);
            const overStretch = Math.max(0, dist - lanyardLength);
            if (overStretch > maxStretch * 0.6) {
                const barrierFrac = Math.min((overStretch - maxStretch * 0.6) / (maxStretch * 0.4), 1.5);
                kEff *= (1 + 2.5 * barrierFrac * barrierFrac);
            }

            const springForce = kEff * stretch;

            // Critical-scaled axial damping keeps recoil smooth across all stretch levels
            const axialVel = slotVx * ux + slotVy * uy;
            const criticalDamping = 2 * Math.sqrt(kEff * MASS);
            const dampingForce = STRAP_DAMPING_RATIO * criticalDamping * axialVel;

            const totalTension = Math.max(0, Math.min(MAX_STRAP_FORCE, springForce + dampingForce));
            return {
                fx: -totalTension * ux,
                fy: -totalTension * uy
            };
        }

        function stepPhysics(dt) {
            const subDt = dt / SUBSTEPS;

            for (let s = 0; s < SUBSTEPS; s++) {
                const sinA = Math.sin(cardAngle);
                const cosA = Math.cos(cardAngle);

                // Punch slot position & velocity in world space
                const rSlotX = comFromSlot * sinA;
                const rSlotY = -comFromSlot * cosA;
                const sx = comPos.x + rSlotX;
                const sy = comPos.y + rSlotY;
                const slotVx = comVel.x - cardAngularVel * rSlotY;
                const slotVy = comVel.y + cardAngularVel * rSlotX;

                // Start with gravity + air drag at COM
                let fx = -LINEAR_AIR_DRAG * comVel.x;
                let fy = MASS * GRAVITY - LINEAR_AIR_DRAG * comVel.y;
                let torque = -ANGULAR_DAMPING * inertiaCom * cardAngularVel;

                // 1. Nonlinear Rubber Strap Tension at Punch Slot
                const dx = sx - anchorX;
                const dy = sy - anchorY;
                const dist = Math.hypot(dx, dy);

                if (dist > naturalLength && dist > 1e-4) {
                    const ux = dx / dist;
                    const uy = dy / dist;
                    const tension = computeRubberTension(dist, ux, uy, slotVx, slotVy);

                    fx += tension.fx;
                    fy += tension.fy;
                    torque += rSlotX * tension.fy - rSlotY * tension.fx;
                }

                // 2. Pointer Grab Spring at Exact Grab Point
                if (isDragging) {
                    const rGrabX = grabLocalCom.x * cosA - grabLocalCom.y * sinA;
                    const rGrabY = grabLocalCom.x * sinA + grabLocalCom.y * cosA;

                    const gx = comPos.x + rGrabX;
                    const gy = comPos.y + rGrabY;
                    const grabVx = comVel.x - cardAngularVel * rGrabY;
                    const grabVy = comVel.y + cardAngularVel * rGrabX;

                    let pFx = POINTER_STIFFNESS * (dragPointer.x - gx) - POINTER_DAMPING * grabVx;
                    let pFy = POINTER_STIFFNESS * (dragPointer.y - gy) - POINTER_DAMPING * grabVy;

                    const pMag = Math.hypot(pFx, pFy);
                    if (pMag > MAX_POINTER_FORCE) {
                        const scale = MAX_POINTER_FORCE / pMag;
                        pFx *= scale;
                        pFy *= scale;
                    }

                    fx += pFx;
                    fy += pFy;
                    torque += rGrabX * pFy - rGrabY * pFx;
                }

                // 3. Semi-Implicit Euler Integration
                comVel.x += (fx / MASS) * subDt;
                comVel.y += (fy / MASS) * subDt;
                comPos.x += comVel.x * subDt;
                comPos.y += comVel.y * subDt;

                cardAngularVel += (torque / inertiaCom) * subDt;
                if (cardAngularVel > MAX_ANGULAR_VEL) cardAngularVel = MAX_ANGULAR_VEL;
                if (cardAngularVel < -MAX_ANGULAR_VEL) cardAngularVel = -MAX_ANGULAR_VEL;
                cardAngle += cardAngularVel * subDt;

                if (cardAngle > Math.PI) cardAngle -= Math.PI * 2;
                if (cardAngle < -Math.PI) cardAngle += Math.PI * 2;

                // 4. Top Mounting Fixture Boundary (prevent slot passing above clamp)
                const minSlotY = anchorY + 10;
                const newSlotY = comPos.y - comFromSlot * Math.cos(cardAngle);
                if (newSlotY < minSlotY) {
                    comPos.y += (minSlotY - newSlotY);
                    if (comVel.y < 0) comVel.y *= -0.25;
                }
            }

            sanitizeState();
            updateSlotFromCom();

            // 5. Idle / Sleep Detection
            if (!isDragging) {
                const restDist = Math.hypot(slotPos.x - anchorX, slotPos.y - (anchorY + lanyardLength));
                const speed = Math.hypot(comVel.x, comVel.y);
                const energy = restDist + speed * 0.12 + Math.abs(cardAngle) * 18 + Math.abs(cardAngularVel) * 6;

                if (energy < 0.75) {
                    sleepTimer += dt;
                    if (sleepTimer >= SLEEP_TIME_THRESHOLD) {
                        setComFromRestSlot(anchorX, anchorY + lanyardLength);
                        isSleeping = true;
                    }
                } else {
                    sleepTimer = 0;
                }
            } else {
                sleepTimer = 0;
            }
        }

        // ================= CATENARY RUBBER RIBBON RENDERER =================
        function renderRubberLanyard() {
            ctx.clearRect(0, 0, canvasWidth, canvasHeight);

            const dx = slotPos.x - anchorX;
            const dy = slotPos.y - anchorY;
            const dist = Math.hypot(dx, dy);
            const safeDist = Math.max(dist, 1e-4);
            const chordAngle = Math.atan2(dy, dx);
            const stretchRatio = dist / Math.max(lanyardLength, 1);

            // Poisson thinning under tension
            const currentWidth = stretchRatio > 1
                ? Math.max(9.5, strapWidth / Math.pow(stretchRatio, 0.36))
                : strapWidth;

            const hw = currentWidth * 0.5;
            const taperHw = hw * 0.84;

            // C1-continuous catenary sag approximation when slack (dist < L0)
            let sag = 0;
            if (dist < lanyardLength) {
                const excessSq = Math.max(0, lanyardLength * lanyardLength - dist * dist);
                sag = Math.min(54, 0.42 * Math.sqrt(excessSq));
            }

            const ctrlX = (anchorX + slotPos.x) * 0.5;
            const ctrlY = (anchorY + slotPos.y) * 0.5 + sag;

            // Sample Bezier centerline & compute exact curve normals so width never pinches
            for (let i = 0; i <= CURVE_SEGMENTS; i++) {
                const t = i / CURVE_SEGMENTS;
                const omt = 1 - t;

                const px = omt * omt * anchorX + 2 * omt * t * ctrlX + t * t * slotPos.x;
                const py = omt * omt * anchorY + 2 * omt * t * ctrlY + t * t * slotPos.y;

                let tx = 2 * omt * (ctrlX - anchorX) + 2 * t * (slotPos.x - ctrlX);
                let ty = 2 * omt * (ctrlY - anchorY) + 2 * t * (slotPos.y - ctrlY);
                const tLen = Math.hypot(tx, ty);
                if (tLen > 1e-4) {
                    tx /= tLen;
                    ty /= tLen;
                } else {
                    tx = dx / safeDist;
                    ty = dy / safeDist;
                }

                const nx = -ty;
                const ny = tx;
                const halfW = hw + (taperHw - hw) * t;

                curvePts[i].x = px;
                curvePts[i].y = py;
                leftPts[i].x = px - nx * halfW;
                leftPts[i].y = py - ny * halfW;
                rightPts[i].x = px + nx * halfW;
                rightPts[i].y = py + ny * halfW;
            }

            ctx.save();

            // 1. Fill Elastic Rubber Ribbon Body
            ctx.beginPath();
            ctx.moveTo(leftPts[0].x, leftPts[0].y);
            for (let i = 1; i <= CURVE_SEGMENTS; i++) {
                ctx.lineTo(leftPts[i].x, leftPts[i].y);
            }
            for (let i = CURVE_SEGMENTS; i >= 0; i--) {
                ctx.lineTo(rightPts[i].x, rightPts[i].y);
            }
            ctx.closePath();

            const tensionNorm = Math.min(Math.max((stretchRatio - 1) / 1.5, 0), 1);
            const grad = ctx.createLinearGradient(leftPts[0].x, leftPts[0].y, rightPts[0].x, rightPts[0].y);
            grad.addColorStop(0, tensionNorm > 0.25 ? '#ff6952' : '#f84f38');
            grad.addColorStop(0.5, '#ef3d27');
            grad.addColorStop(1, '#d62a14');
            ctx.fillStyle = grad;
            ctx.fill();

            // 2. Neo-Brutalist 2px Outer Edges
            ctx.strokeStyle = '#171717';
            ctx.lineWidth = 2;
            ctx.lineJoin = 'round';
            ctx.beginPath();
            ctx.moveTo(leftPts[0].x, leftPts[0].y);
            for (let i = 1; i <= CURVE_SEGMENTS; i++) ctx.lineTo(leftPts[i].x, leftPts[i].y);
            ctx.moveTo(rightPts[0].x, rightPts[0].y);
            for (let i = 1; i <= CURVE_SEGMENTS; i++) ctx.lineTo(rightPts[i].x, rightPts[i].y);
            ctx.stroke();

            // 3. Silicone Material Highlight & Stretched Stitch Line
            ctx.save();
            ctx.strokeStyle = `rgba(255, 255, 255, ${(0.24 + tensionNorm * 0.16).toFixed(2)})`;
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            for (let i = 0; i <= CURVE_SEGMENTS; i++) {
                const hx = curvePts[i].x + (leftPts[i].x - curvePts[i].x) * 0.72;
                const hy = curvePts[i].y + (leftPts[i].y - curvePts[i].y) * 0.72;
                if (i === 0) ctx.moveTo(hx, hy);
                else ctx.lineTo(hx, hy);
            }
            ctx.stroke();

            const dashScale = Math.max(1, stretchRatio * 0.9);
            ctx.setLineDash([4 * dashScale, 4 * dashScale]);
            ctx.strokeStyle = 'rgba(255, 255, 255, 0.34)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            for (let i = 0; i <= CURVE_SEGMENTS; i++) {
                const sx = curvePts[i].x + (rightPts[i].x - curvePts[i].x) * 0.72;
                const sy = curvePts[i].y + (rightPts[i].y - curvePts[i].y) * 0.72;
                if (i === 0) ctx.moveTo(sx, sy);
                else ctx.lineTo(sx, sy);
            }
            ctx.stroke();
            ctx.restore();

            // 4. Repeating Company Branding Text along Ribbon
            if (dist > 52 && currentWidth >= 12.5) {
                const defaultPlaceholder = isMobile ? 'YOUR COMPANY' : "ADD YOUR COMPANY'S NAME";
                const displayWord = recruiterCompanyName ? recruiterCompanyName.toUpperCase() : defaultPlaceholder;
                const repeatUnit = `${displayWord}  ★  `;

                const fontSize = Math.max(7, Math.min(9.5, (isMobile ? 8 : 9.5) * (currentWidth / strapWidth)));
                ctx.save();
                ctx.font = `bold ${fontSize.toFixed(1)}px monospace`;
                ctx.fillStyle = '#ffffff';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
                ctx.shadowBlur = 2;

                const unitWidth = ctx.measureText(repeatUnit).width;
                if (unitWidth > 0) {
                    const availableLen = dist - 24;
                    const count = Math.max(1, Math.floor(availableLen / unitWidth));
                    const startDist = 14 + (availableLen - count * unitWidth) * 0.5 + unitWidth * 0.5;

                    if (sag < 4) {
                        // Straight / taut orientation
                        ctx.translate(anchorX, anchorY);
                        ctx.rotate(chordAngle);
                        for (let i = 0; i < count; i++) {
                            ctx.fillText(repeatUnit, startDist + i * unitWidth, 0);
                        }
                    } else {
                        // Follow curve midpoint when slack
                        const mid = curvePts[CURVE_SEGMENTS >> 1];
                        const midPrev = curvePts[(CURVE_SEGMENTS >> 1) - 1];
                        const midNext = curvePts[(CURVE_SEGMENTS >> 1) + 1];
                        const midAngle = Math.atan2(midNext.y - midPrev.y, midNext.x - midPrev.x);
                        ctx.translate(mid.x, mid.y);
                        ctx.rotate(midAngle);
                        ctx.fillText(displayWord, 0, 0);
                    }
                }
                ctx.restore();
            }

            // 5. Top Mounting Clamp Fixture (navbar seam)
            ctx.fillStyle = '#171717';
            ctx.fillRect(anchorX - strapWidth / 2 - 4, anchorY - 4, strapWidth + 8, 9);
            ctx.fillStyle = '#e4e4e7';
            ctx.fillRect(anchorX - 6, anchorY - 1, 12, 2);

            // 6. Metal Connector Ring at Card Punch Slot
            ctx.fillStyle = '#171717';
            ctx.beginPath();
            ctx.arc(slotPos.x, slotPos.y, isMobile ? 3.8 : 4.8, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = '#f4f4f5';
            ctx.beginPath();
            ctx.arc(slotPos.x, slotPos.y, isMobile ? 1.6 : 2.1, 0, Math.PI * 2);
            ctx.fill();

            ctx.restore();
        }

        function render() {
            updateSlotFromCom();
            const cardLeft = slotPos.x - cardWidth * 0.5;
            const cardTop = slotPos.y - slotOffset;
            cardEl.style.transform = `translate3d(${cardLeft.toFixed(2)}px, ${cardTop.toFixed(2)}px, 0px) rotate(${cardAngle.toFixed(4)}rad)`;
            if (isHoveringCard || Math.abs(targetGlare.x - currentGlare.x) > 0.08 || Math.abs(cardAngle) > 0.002) {
                currentGlare.x += (targetGlare.x - currentGlare.x) * 0.16;
                currentGlare.y += (targetGlare.y - currentGlare.y) * 0.16;
                currentGlare.opacity += (targetGlare.opacity - currentGlare.opacity) * 0.16;
                applyGlareVariables();
            }
            renderRubberLanyard();
        }

        // ================= FIXED-TIMESTEP ANIMATION LOOP =================
        function loop(currentTime = performance.now()) {
            if ((!isHeroVisible && !isDragging) || isSleeping) {
                animFrameId = null;
                return;
            }

            const frameDt = Math.min(Math.max((currentTime - lastFrameTime) / 1000, 0), MAX_FRAME_DT);
            lastFrameTime = currentTime;
            accumulator += frameDt;

            while (accumulator >= FIXED_DT) {
                stepPhysics(FIXED_DT);
                accumulator -= FIXED_DT;
                if (isSleeping) {
                    accumulator = 0;
                    break;
                }
            }

            render();

            if (!isSleeping) {
                animFrameId = requestAnimationFrame(loop);
            } else {
                animFrameId = null;
            }
        }

        // ================= OBSERVERS, RESIZE & VISIBILITY =================
        let intersectionObserver = null;
        if ('IntersectionObserver' in window) {
            intersectionObserver = new IntersectionObserver((entries) => {
                for (let i = 0; i < entries.length; i++) {
                    if (entries[i].target === heroSection) {
                        isHeroVisible = entries[i].isIntersecting;
                        if (isHeroVisible && !isSleeping && !animFrameId) {
                            lastFrameTime = performance.now();
                            accumulator = 0;
                            animFrameId = requestAnimationFrame(loop);
                        }
                    }
                }
            }, { threshold: 0.05 });
            intersectionObserver.observe(heroSection);
        }

        let resizeObserver = null;
        if ('ResizeObserver' in window) {
            resizeObserver = new ResizeObserver(() => {
                updateDimensions(false);
                render();
            });
            resizeObserver.observe(heroSection);
        }

        let resizeTimer = null;
        function onWindowResize() {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                updateDimensions(false);
                wakePhysics();
                render();
            }, 100);
        }

        function onWindowLoad() {
            updateDimensions(false);
            render();
        }

        function onVisibilityChange() {
            if (document.hidden) {
                endDrag();
            } else {
                lastFrameTime = performance.now();
                accumulator = 0;
            }
        }

        window.addEventListener('resize', onWindowResize);
        window.addEventListener('load', onWindowLoad);
        document.addEventListener('visibilitychange', onVisibilityChange);

        // Initialize & start
        updateDimensions(true);
        if (recruiterCompanyName) {
            updateCompanyBranding(recruiterCompanyName);
        }
        renderLinkedInQR();
        render();
        wakePhysics();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initHangingCard);
    } else {
        initHangingCard();
    }
})();
