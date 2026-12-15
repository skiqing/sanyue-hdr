'use strict';
// HDR Vision — url-watch-main.js（MAIN world，document_start）
//
// F5：SPA 的 history.pushState / replaceState 由页面自己的 JS 调用，而 content
// script 默认运行在隔离世界 —— 在隔离世界里给 history 打补丁拦不到主世界的调用，
// 路由切换后既不会重新扫描 DOM，也不会给播放器换源留补扫窗口。
//
// 这里把补丁打在主世界，通过 document 上的自定义事件通知隔离世界
// （两个世界共享同一个 document，事件可以穿透）。
// 只做「URL 变了就通知」这一件事，不读设置、不碰 DOM，保持最小侵入。

(function () {
  var EVENT_NAME = 'hdrvision:urlchange';
  var lastHref = location.href;

  function notify() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    try {
      document.dispatchEvent(new CustomEvent(EVENT_NAME));
    } catch (e) {
      // 自定义事件构造失败（极旧内核）：静默忽略，隔离世界的 popstate 兜底仍在
    }
  }

  for (var i = 0; i < 2; i++) {
    var name = i === 0 ? 'pushState' : 'replaceState';
    var original = history[name];
    if (typeof original !== 'function') continue;
    history[name] = (function (fn) {
      return function () {
        var ret = fn.apply(this, arguments);
        notify();
        return ret;
      };
    })(original);
  }

  // 主世界自己的前进/后退也要通知（隔离世界同样监听，这里保证 lastHref 一致）
  window.addEventListener('popstate', notify);
  window.addEventListener('hashchange', notify);
})();
