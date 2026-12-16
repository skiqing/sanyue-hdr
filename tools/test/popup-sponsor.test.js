// ============================================================================
// popup-sponsor.test.js —— 2.2.19：插件弹窗右上角赞助入口 + 支付宝赞赏码弹层
//
// 覆盖：
//   - popup.html：header 徽章按钮 / 赞助弹层（初始 hidden）/ 二维码图片引用
//   - popup.js：el 映射、开合函数（modal-open + inert + 焦点归还）、遮罩 / Esc / Tab 圈闭
//   - locale：zh_CN / en 双份文案齐全
//   - 资源：src/popup/sponsor-alipay.png 存在、PNG 签名、2:3 比例、已入打包清单
//
// 运行：node --test tools/test/popup-sponsor.test.js
// ============================================================================
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const html = read('src/popup/popup.html');
const popup = read('src/popup/popup.js');
const localeZh = JSON.parse(read('_locales/zh_CN/messages.json'));
const localeEn = JSON.parse(read('_locales/en/messages.json'));
const { RUNTIME_FILES } = require('../pack.js');

const SPONSOR_KEYS = [
  'sponsorBadge', 'sponsorTitle', 'sponsorDesc', 'sponsorHint',
  'sponsorQrAlt', 'sponsorClose', 'sponsorCloseLabel',
];

// ---------- popup.html ----------
test('行为：popup.html header 右上角有赞助按钮（位于 .app-header 内、可访问属性齐全）', () => {
  const headerStart = html.indexOf('<header class="app-header">');
  const headerEnd = html.indexOf('</header>', headerStart);
  assert.ok(headerStart > 0 && headerEnd > headerStart, '缺 app-header');
  const header = html.slice(headerStart, headerEnd);
  const btnStart = header.indexOf('id="sponsor-open"');
  assert.ok(btnStart > 0, '赞助按钮必须在 header 内（插件页面打开即可见）');
  const btn = header.slice(Math.max(0, btnStart - 120), btnStart + 260);
  assert.match(btn, /<button[^>]*class="sponsor-badge"/, '徽章按钮必须有 sponsor-badge 类');
  assert.match(btn, /aria-haspopup="dialog"/, '必须声明 aria-haspopup=dialog');
  assert.match(btn, /aria-controls="sponsor-modal"/, '必须指向赞助弹层 id');
  assert.match(btn, /data-i18n="sponsorBadge"/, '按钮文案必须走 i18n（sponsorBadge）');
  assert.match(btn, />♥ 赞赏</, '默认文案应为「♥ 赞赏」');
});

test('行为：popup.html 赞助弹层默认 hidden，含二维码图片与关闭控件', () => {
  assert.match(html, /<div class="modal-overlay" id="sponsor-modal" hidden>/,
    '赞助弹层必须是默认 hidden 的 modal-overlay');
  const modalStart = html.indexOf('id="sponsor-modal"');
  const modal = html.slice(modalStart, modalStart + 1600);
  assert.match(modal, /role="dialog" aria-modal="true"/, '弹层必须有 dialog 语义');
  assert.match(modal, /aria-labelledby="sponsor-modal-title"/, '必须绑定标题');
  assert.match(modal, /id="sponsor-close"[^>]*type="button"/, '必须有右上角关闭按钮');
  assert.match(modal, /id="sponsor-done"[^>]*data-i18n="sponsorClose"/, '必须有底部关闭按钮');
  assert.match(modal, /<img src="sponsor-alipay\.png" class="sponsor-qr" alt="Alipay QR"/,
    '必须内嵌本地赞赏码图片（相对 popup.html；alt 由 applyI18n 按语言覆盖）');
  assert.match(modal, /data-i18n="sponsorTitle"/);
  assert.match(modal, /data-i18n="sponsorDesc"/);
  assert.match(modal, /data-i18n="sponsorHint"/);
});

// ---------- popup.js ----------
test('行为：popup.js el 映射覆盖赞助入口四元素与二维码', () => {
  for (const [key, id] of [
    ['sponsorOpen', 'sponsor-open'],
    ['sponsorModal', 'sponsor-modal'],
    ['sponsorClose', 'sponsor-close'],
    ['sponsorDone', 'sponsor-done'],
  ]) {
    assert.ok(popup.includes(`${key}: document.getElementById('${id}')`), `el 缺 ${key} -> #${id}`);
  }
  assert.ok(popup.includes("sponsorQr: document.querySelector('.sponsor-qr')"), 'el 缺 sponsorQr');
});

test('行为：赞助弹层开合锁定底层（modal-open + inert）、关闭归还焦点', () => {
  const fn = popup.slice(popup.indexOf('function openSponsorDialog()'), popup.indexOf('function setRecommendedBusy('));
  assert.ok(fn.includes('el.sponsorModal.hidden = false'), '打开必须去掉 hidden');
  assert.ok(fn.includes("document.body.classList.add('modal-open')"), '打开必须锁定 body 滚动');
  assert.ok(fn.includes('appRoot.inert = true'), '打开必须 inert 底层 .app');
  assert.ok(fn.includes('el.sponsorClose.focus()'), '打开后焦点落在关闭按钮');
  assert.ok(fn.includes('el.sponsorModal.hidden = true'), '关闭必须恢复 hidden');
  assert.ok(fn.includes("document.body.classList.remove('modal-open')"), '关闭必须解锁 body');
  assert.ok(fn.includes('appRoot.inert = false'), '关闭必须解除 inert');
  assert.ok(fn.includes('el.sponsorOpen.focus()'), '关闭后焦点归还徽章按钮');
});

test('行为：赞助弹层绑定点击 / 遮罩 / Esc / Tab 圈闭，applyI18n 设置 alt 与 aria-label', () => {
  const bindStart = popup.indexOf('// ★ 2.2.19：赞助入口');
  assert.ok(bindStart > 0, '缺赞助监听块');
  const bind = popup.slice(bindStart, bindStart + 1600);
  assert.ok(bind.includes("el.sponsorOpen.addEventListener('click', openSponsorDialog)"));
  assert.ok(bind.includes("el.sponsorClose.addEventListener('click', closeSponsorDialog)"));
  assert.ok(bind.includes("el.sponsorDone.addEventListener('click', closeSponsorDialog)"));
  assert.ok(bind.includes('e.target === el.sponsorModal'), '点遮罩关闭');
  assert.ok(bind.includes("e.key === 'Escape'"), 'Esc 关闭');
  assert.ok(bind.includes("e.key !== 'Tab'"), 'Tab 焦点圈闭');
  assert.ok(bind.includes('el.sponsorModal.contains(document.activeElement)'));
  assert.ok(popup.includes("el.sponsorQr.alt = t('sponsorQrAlt'"), 'applyI18n 必须同步二维码 alt');
  assert.ok(popup.includes("el.sponsorClose.setAttribute('aria-label', t('sponsorCloseLabel'"),
    'applyI18n 必须同步关闭按钮 aria-label');
});

// ---------- locale ----------
test('行为：赞助文案中英文两套齐全且非空', () => {
  for (const key of SPONSOR_KEYS) {
    for (const [loc, data] of [['zh_CN', localeZh], ['en', localeEn]]) {
      const entry = data[key];
      assert.ok(entry && typeof entry.message === 'string' && entry.message.trim(),
        `${loc} 缺文案或为空: ${key}`);
    }
  }
  assert.ok(localeZh.sponsorBadge.message.includes('赞赏'));
  assert.ok(localeEn.sponsorBadge.message.toLowerCase().includes('sponsor'));
});

// ---------- 资源与打包 ----------
test('行为：赞赏码 PNG 已进打包清单且为真实 2:3 PNG', () => {
  const rel = 'src/popup/sponsor-alipay.png';
  assert.ok(RUNTIME_FILES.includes(rel), 'RUNTIME_FILES 必须包含 ' + rel);
  const buf = fs.readFileSync(path.join(ROOT, rel));
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    '必须是真实 PNG 签名（不是改后缀的 JPEG）');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  assert.ok(width > 200 && height > 300, `赞赏码尺寸过小: ${width}x${height}`);
  assert.ok(Math.abs(width * 3 - height * 2) <= 2, `赞赏码应为 2:3 比例，实际 ${width}x${height}`);
  assert.ok(buf.length > 30000, '赞赏码图片内容异常偏小');
});
