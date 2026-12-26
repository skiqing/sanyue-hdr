/*! 卅月 HDR (HDR Vision) · Copyright (c) 2026 卅月 · Source licensed under MIT (see LICENSE) · Name and logo reserved · https://skiqing.github.io/sanyue-hdr/ */
'use strict';
// HDR Vision — renderers.js（从 content-script.js 拆出，Phase 3 / P3-4）

// P3-2：视频 / 图片共用的尺寸缩放。renderScale 走 RANGES，7680 是单边硬上限。
// 阶段 3：force8kDownscale=true 时 8K 源降到 4K（3840），省显存。
function scaleForSize(settings, w, h) {
  const userScale = clampUnit('renderScale', settings?.renderScale ?? 1.0, 1.0);
  const maxSide = Math.max(w, h);
  const hardCap = settings?.performance?.force8kDownscale && maxSide > 3840 ? 3840 : 7680;
  const globalCap = maxSide > hardCap ? hardCap / maxSide : 1.0;
  return userScale * globalCap;
}
