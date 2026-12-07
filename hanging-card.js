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
        const dragPointer = { x: 0, y: 0 };
        const grabLocalCom = { x: 0, y: 0 }; // Grab point in card-local coords relative to COM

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
                    cardCompanyLabel.textContent = `${recruiterCompanyName.toUpperCase()} // PASS`;
                    cardCompanyLabel.classList.remove('text-neutral-500');
                    cardCompanyLabel.classList.add('text-accent-green');
                } else {
                    cardCompanyLabel.textContent = '2026 // ID';
                }
            }

            render();
        }

        if (recruiterCompanyName) {
            updateCompanyBranding(recruiterCompanyName);
        }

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

        function onCardPointerDown(e) {
            if (e.pointerType === 'mouse' && e.button !== 0) return;

            e.preventDefault();
            closeRibbonEditor();

            isDragging = true;
            activePointerId = e.pointerId;
            cardEl.style.cursor = 'grabbing';

            if (dragHint) {
                dragHint.style.opacity = '0';
            }

            try {
                cardEl.setPointerCapture(e.pointerId);
            } catch (_) {}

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

            const heroRect = heroSection.getBoundingClientRect();
            dragPointer.x = e.clientX - heroRect.left;
            dragPointer.y = e.clientY - heroRect.top;
        }

        function endDrag(e) {
            if (!isDragging) return;
            if (e && e.pointerId !== undefined && activePointerId !== null && e.pointerId !== activePointerId) {
                return;
            }

            isDragging = false;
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
        }

        cardEl.addEventListener('pointerdown', onCardPointerDown);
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
        render();
        wakePhysics();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initHangingCard);
    } else {
        initHangingCard();
    }
})();
