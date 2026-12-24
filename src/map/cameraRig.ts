import type { Map as MapLibreMap } from 'maplibre-gl';

export interface CameraRigOptions {
  /** Called once when keyboard or right-drag input takes over the camera (e.g. to exit chase cam). */
  onUserTakeover?: () => void;
}

const DEG = Math.PI / 180;
const MIN_PITCH = 0;
const MAX_PITCH = 78;

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Attaches smooth WASD + Q/E (+ R/F pitch) keyboard flight controls and
 * damped right-click orbit/tilt controls to a MapLibre map instance.
 */
export function attachCameraRig(map: MapLibreMap, options: CameraRigOptions = {}): () => void {
  const canvas = map.getCanvas();
  const keys = new Set<string>();

  // Disable MapLibre's built-in raw right-click dragRotate so we can drive
  // right-click orbit/tilt with smooth inertia and zero twitchiness.
  map.dragRotate.disable();

  // Smoothed velocities
  let vxForward = 0; // screen-relative forward pixels/sec
  let vxRight = 0;   // screen-relative right pixels/sec
  let vBearing = 0;  // degrees/sec
  let vPitch = 0;    // degrees/sec

  // Smooth right-click drag targets (accumulated deltas eased out over frames)
  let rightDragging = false;
  let lastMouseX = 0;
  let lastMouseY = 0;
  let pendingBearingDelta = 0;
  let pendingPitchDelta = 0;

  let rafId = 0;
  let lastTime = 0;
  let notifiedTakeover = false;
  let yieldUntil = 0;

  const notifyTakeover = () => {
    if (!notifiedTakeover) {
      notifiedTakeover = true;
      options.onUserTakeover?.();
    }
  };

  const ensureLoop = () => {
    if (rafId !== 0) return;
    lastTime = performance.now();
    rafId = requestAnimationFrame(tick);
  };

  const tick = (now: number) => {
    const dt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;

    // 1. Read desired keyboard input
    const shift = keys.has('ShiftLeft') || keys.has('ShiftRight');
    const boost = shift ? 2.15 : 1.0;

    const fwdInput = (keys.has('KeyW') ? 1 : 0) - (keys.has('KeyS') ? 1 : 0);
    const rightInput = (keys.has('KeyD') ? 1 : 0) - (keys.has('KeyA') ? 1 : 0);
    const yawInput = (keys.has('KeyE') ? 1 : 0) - (keys.has('KeyQ') ? 1 : 0);
    const pitchInput = (keys.has('KeyR') ? 1 : 0) - (keys.has('KeyF') ? 1 : 0);

    // Base pan speed in screen pixels/sec (naturally scales with zoom level)
    const panSpeedPx = 520 * boost;
    const yawSpeedDeg = 72 * boost;
    const pitchSpeedDeg = 42 * boost;

    // Normalize diagonal WASD movement so diagonals aren't faster
    const mag = Math.hypot(fwdInput, rightInput);
    const targetForward = mag > 0 ? (fwdInput / mag) * panSpeedPx : 0;
    const targetRight = mag > 0 ? (rightInput / mag) * panSpeedPx : 0;
    const targetBearing = yawInput * yawSpeedDeg;
    const targetPitch = pitchInput * pitchSpeedDeg;

    // Exponential damping for silky acceleration and crisp, clean deceleration
    const accel = 1 - Math.exp(-12 * dt);
    const decel = 1 - Math.exp(-15 * dt);

    vxForward += (targetForward - vxForward) * (targetForward !== 0 ? accel : decel);
    vxRight += (targetRight - vxRight) * (targetRight !== 0 ? accel : decel);
    vBearing += (targetBearing - vBearing) * (targetBearing !== 0 ? accel : decel);
    vPitch += (targetPitch - vPitch) * (targetPitch !== 0 ? accel : decel);

    // 2. Ease pending right-click drag deltas smoothly
    const dragEase = 1 - Math.exp(-20 * dt);
    const stepBearingDrag = pendingBearingDelta * dragEase;
    const stepPitchDrag = pendingPitchDelta * dragEase;
    pendingBearingDelta -= stepBearingDrag;
    pendingPitchDelta -= stepPitchDrag;

    const dBearing = vBearing * dt + stepBearingDrag;
    const dPitch = vPitch * dt + stepPitchDrag;

    // Never call jumpTo() while MapLibre's scrollZoom or dragPan is active (jumpTo calls stop()
    // internally, which cancels active wheel-zoom easing and causes stuttering).
    if (performance.now() < yieldUntil || map.scrollZoom.isActive() || map.dragPan.isActive()) {
      vxForward = 0;
      vxRight = 0;
      vBearing = 0;
      vPitch = 0;
      pendingBearingDelta = 0;
      pendingPitchDelta = 0;
      if (keys.size > 0 || rightDragging) {
        rafId = requestAnimationFrame(tick);
      } else {
        rafId = 0;
        notifiedTakeover = false;
      }
      return;
    }

    // 3. Apply camera updates only while motion is actually visible (avoids sub-pixel jumpTo thrashing)
    const movingPan = Math.abs(vxForward) > 6 || Math.abs(vxRight) > 6;
    const movingRot = Math.abs(dBearing) > 0.03 || Math.abs(dPitch) > 0.02;

    if (movingPan || movingRot) {
      let nextCenter = map.getCenter();

      if (movingPan) {
        // Convert screen-pixel pan into map projection offset along current bearing
        const centerPx = map.project(nextCenter);
        // Forward moves the camera toward the top of the screen (-Y in screen coords)
        const nextPxX = centerPx.x + vxRight * dt;
        const nextPxY = centerPx.y - vxForward * dt;
        nextCenter = map.unproject([nextPxX, nextPxY]);
      }

      const nextBearing = map.getBearing() + dBearing;
      const nextPitch = clamp(map.getPitch() + dPitch, MIN_PITCH, MAX_PITCH);

      // Avoid unused DEG warning while keeping orientation math explicit
      void DEG;

      map.jumpTo({
        center: nextCenter,
        bearing: nextBearing,
        pitch: nextPitch,
      });
    }

    // 4. Keep looping only while input or noticeable inertia remains
    const hasInertia =
      keys.size > 0 ||
      rightDragging ||
      Math.abs(vxForward) > 8 ||
      Math.abs(vxRight) > 8 ||
      Math.abs(vBearing) > 1.2 ||
      Math.abs(vPitch) > 0.8 ||
      Math.abs(pendingBearingDelta) > 0.08 ||
      Math.abs(pendingPitchDelta) > 0.08;

    if (hasInertia) {
      rafId = requestAnimationFrame(tick);
    } else {
      vxForward = 0;
      vxRight = 0;
      vBearing = 0;
      vPitch = 0;
      pendingBearingDelta = 0;
      pendingPitchDelta = 0;
      rafId = 0;
      notifiedTakeover = false;
    }
  };

  // --- Keyboard listeners ---
  const NAV_CODES = new Set([
    'KeyW',
    'KeyA',
    'KeyS',
    'KeyD',
    'KeyQ',
    'KeyE',
    'KeyR',
    'KeyF',
    'ShiftLeft',
    'ShiftRight',
  ]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isTypingTarget(e.target)) return;
    if (!NAV_CODES.has(e.code)) return;

    keys.add(e.code);
    if (e.code !== 'ShiftLeft' && e.code !== 'ShiftRight') {
      notifyTakeover();
    }
    ensureLoop();
  };

  const onKeyUp = (e: KeyboardEvent) => {
    keys.delete(e.code);
  };

  const onWindowBlur = () => {
    keys.clear();
    rightDragging = false;
  };

  // --- Smooth right-click drag rotate/pitch listeners ---
  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
  };

  const clearInertia = () => {
    vxForward = 0;
    vxRight = 0;
    vBearing = 0;
    vPitch = 0;
    pendingBearingDelta = 0;
    pendingPitchDelta = 0;
    if (rafId !== 0 && keys.size === 0 && !rightDragging) {
      cancelAnimationFrame(rafId);
      rafId = 0;
      notifiedTakeover = false;
    }
  };

  const onMouseDown = (e: MouseEvent) => {
    if (e.button === 0) {
      // Left-click drag immediately takes over from any lingering Q/E/WASD inertia.
      clearInertia();
      return;
    }
    if (e.button !== 2) return;
    rightDragging = true;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;
    canvas.style.cursor = 'grabbing';
    notifyTakeover();
    ensureLoop();
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!rightDragging) return;
    const dx = e.clientX - lastMouseX;
    const dy = e.clientY - lastMouseY;
    lastMouseX = e.clientX;
    lastMouseY = e.clientY;

    // Gentle, predictable sensitivity: horizontal drags rotate bearing, vertical drags tilt pitch
    pendingBearingDelta += dx * 0.28;
    pendingPitchDelta -= dy * 0.22;
    ensureLoop();
  };

  const onMouseUp = (e: MouseEvent) => {
    if (e.button !== 2 || !rightDragging) return;
    rightDragging = false;
    canvas.style.cursor = '';
  };

  // Immediately yield residual WASD/right-drag inertia when the user scrolls the mouse wheel,
  // so cameraRig.jumpTo() never cancels MapLibre's active wheel-zoom animation.
  const onWheel = () => {
    clearInertia();
    yieldUntil = performance.now() + 250;
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onWindowBlur);
  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('mousedown', onMouseDown);
  canvas.addEventListener('wheel', onWheel, { passive: true });
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);

  return () => {
    if (rafId !== 0) cancelAnimationFrame(rafId);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('blur', onWindowBlur);
    canvas.removeEventListener('contextmenu', onContextMenu);
    canvas.removeEventListener('mousedown', onMouseDown);
    canvas.removeEventListener('wheel', onWheel);
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    canvas.style.cursor = '';
  };
}
