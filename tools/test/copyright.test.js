// ============================================================================
// copyright.test.js —— 2.2.20：插件内版权保护 + 永久免费声明
//
// 覆盖：
//   - popup.html：首屏「永久免费」提示条、页脚版权行、赞赏弹层内免费/版权声明
//   - popup.js：页脚版本号从 manifest 注入（不在 HTML 写死，避免漂移）
//   - locale：zh_CN / en 两套新文案齐全，且「永久免费」措辞到位
//   - manifest：author / homepage_url；version 与 package.json 同步
//   - LICENSE：MIT 正文 + 版权行，且已随扩展包分发（RUNTIME_FILES）
//   - 版权横幅：全部运行时源码（content/shared/background/popup）文件头均带版权声明
//
// 运行：node --test tools/test/copyright.test.js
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
const manifest = JSON.parse(read('manifest.json'));
const pkg = JSON.parse(read('package.json'));
const localeZh = JSON.parse(read('_locales/zh_CN/messages.json'));
const localeEn = JSON.parse(read('_locales/en/messages.json'));
const { RUNTIME_FILES } = require('../pack.js');

const HOME = 'https://skiqing.github.io/sanyue-hdr/';
const NEW_KEYS = [
  'freeBanner', 'footerCopyright', 'footerFree', 'footerLicense',
  'sponsorFree', 'sponsorCopyright',
];

// ---------- popup.html ----------
test('行为：popup.html 首屏有「永久免费使用」提示条（位于 header 之后、状态卡之前）', () => {
  const headerEnd = html.indexOf('</header>');
  const bannerAt = html.indexOf('id="free-banner"');
  const statusAt = html.indexOf('class="card status-card"');
  assert.ok(headerEnd > 0 && bannerAt > headerEnd && statusAt > bannerAt,
    'free-banner 必须在 header 之后、status-card 之前，打开弹窗即见');
  const banner = html.slice(bannerAt - 80, bannerAt + 400);
  assert.match(banner, /class="free-banner"/);
  assert.match(banner, /role="note"/, '提示条需有 note 语义');
  assert.match(banner, /data-i18n="freeBanner"/, '文案必须走 i18n');
  assert.match(banner, /永久免费使用/, '默认文案必须写明永久免费使用');
  assert.match(banner, /赞赏完全自愿/);
});

test('行为：popup.html 页脚位于 .app 内、推荐弹层之前，含版权/免费/许可声明', () => {
  const footerAt = html.indexOf('id="app-footer"');
  assert.ok(footerAt > 0, '缺 app-footer');
  const modalNoteAt = html.indexOf('<!-- 1.2.32');
  assert.ok(modalNoteAt > footerAt, '页脚必须在 .app 内（推荐弹层注释之前）');
  assert.match(html.slice(footerAt, modalNoteAt), /<\/footer>\s*<\/div>\s*$/,
    '页脚之后应紧跟 .app 的闭合 </div>');
  const footer = html.slice(footerAt - 120, footerAt + 900);
  assert.match(footer, /<footer class="app-footer"/);
  assert.match(footer, /data-i18n="footerCopyright"/);
  assert.match(footer, /data-i18n="footerFree"/);
  assert.match(footer, /data-i18n="footerLicense"/);
  assert.match(footer, /id="footer-version"><\/span>/, '版本号容器默认留空，由 JS 注入');
  assert.match(footer, /版权所有 © 2026 卅月/, '默认文案需含版权署名');
  assert.match(footer, /永久免费使用/);
});

test('行为：赞赏弹层内写明「永久免费 + 赞赏自愿」与版权行', () => {
  const at = html.indexOf('id="sponsor-modal"');
  const modal = html.slice(at, at + 1800);
  assert.match(modal, /data-i18n="sponsorFree"/, '弹层必须有免费声明徽标');
  assert.match(modal, /永久免费使用 · 赞赏完全自愿，不影响任何功能/);
  assert.match(modal, /data-i18n="sponsorCopyright"/, '弹层必须有版权行');
  assert.match(modal, /版权所有 © 2026 卅月/);
  assert.match(modal, /data-i18n="sponsorDesc"/);
  assert.match(modal, /卅月 HDR 永久免费使用/, 'sponsorDesc 默认文案也要写明永久免费');
});

// ---------- popup.js ----------
test('行为：popup.js 把 manifest 版本注入页脚 #footer-version', () => {
  assert.ok(popup.includes("footerVersion: document.getElementById('footer-version')"),
    'el 映射缺 footerVersion');
  const i = popup.indexOf("if (el.footerVersion)");
  assert.ok(i > 0, 'applyI18n 必须处理 footerVersion');
  const block = popup.slice(i, i + 200);
  assert.ok(block.includes("'v' + EXT_VERSION"), '版本号需带 v 前缀并取自 EXT_VERSION');
  assert.ok(block.includes("EXT_VERSION ?"), '无版本时保持空白，不显示 vundefined');
});

// ---------- locale ----------
test('行为：免费/版权文案中英文齐全且措辞到位', () => {
  for (const key of NEW_KEYS) {
    for (const [loc, data] of [['zh_CN', localeZh], ['en', localeEn]]) {
      const entry = data[key];
      assert.ok(entry && typeof entry.message === 'string' && entry.message.trim(),
        `${loc} 缺文案或为空: ${key}`);
    }
  }
  for (const key of ['freeBanner', 'footerFree', 'sponsorFree', 'sponsorDesc']) {
    assert.ok(localeZh[key].message.includes('永久免费'), `zh_CN ${key} 必须写明「永久免费」`);
  }
  for (const key of ['freeBanner', 'footerFree', 'sponsorFree', 'sponsorDesc']) {
    assert.ok(/free/i.test(localeEn[key].message), `en ${key} 必须包含 free`);
  }
  assert.ok(/©\s*2026\s*卅月/.test(localeZh.footerCopyright.message), '中文页脚需带版权年份与署名');
  assert.ok(/Copyright\s*©\s*2026/.test(localeEn.footerCopyright.message), '英文页脚需带 Copyright');
  assert.ok(/Copyright\s*©\s*2026/.test(localeEn.sponsorCopyright.message));
});

// ---------- manifest / LICENSE / 打包 ----------
test('行为：manifest 声明作者与主页，版本与 package.json 同步', () => {
  assert.equal(manifest.author, '卅月');
  assert.equal(manifest.homepage_url, HOME);
  assert.equal(manifest.version, pkg.version, 'manifest 与 package.json 版本必须一致');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test('行为：LICENSE 为 MIT 正文带版权行，并随扩展包分发', () => {
  const lic = read('LICENSE');
  assert.match(lic, /^MIT License\n/);
  assert.match(lic, /Copyright \(c\) 2026 卅月/);
  assert.match(lic, /Permission is hereby granted, free of charge/);
  assert.ok(RUNTIME_FILES.includes('LICENSE'), 'LICENSE 必须进入 RUNTIME_FILES（MIT 要求随附声明）');
  assert.ok(RUNTIME_FILES.includes('THIRD_PARTY_NOTICES.md'));
});

test('行为：全部运行时源码文件头均带版权横幅（JS 必须在最顶部，rife-rt 保留 BOM）', () => {
  const jsFiles = [
    'src/background/service-worker.js',
    'src/shared/settings-schema.js', 'src/shared/tone-math.js',
    ...manifest.content_scripts[0].js,
    'src/popup/popup.js',
  ];
  const BANNER_JS = /^(?:\uFEFF)?\/\*! 卅月 HDR \(HDR Vision\) · Copyright \(c\) 2026 卅月 · Source licensed under MIT \(see LICENSE\) · Name and logo reserved · https:\/\/skiqing\.github\.io\/sanyue-hdr\/ \*\//;
  for (const rel of new Set(jsFiles)) {
    const s = read(rel);
    assert.match(s, BANNER_JS, `${rel} 文件头缺版权横幅（或不在最顶部）`);
  }
  // rife-rt.js 原本带 BOM：BOM 保持在最前，不能被横幅顶掉
  const rt = read('src/content/rife-rt.js');
  assert.equal(rt.charCodeAt(0), 0xFEFF, 'rife-rt.js 的 BOM 必须保留');
  assert.match(rt, BANNER_JS);

  const css = read('src/popup/popup.css');
  assert.match(css, /^\/\*! 卅月 HDR \(HDR Vision\) · Copyright \(c\) 2026 卅月 · Source licensed under MIT \(see LICENSE\) · Name and logo reserved · https:\/\/skiqing\.github\.io\/sanyue-hdr\/ \*\//,
    'popup.css 文件头缺版权横幅');

  const htmlHead = html.slice(0, 360);
  assert.match(htmlHead, /^<!DOCTYPE html>\r?\n<!-- 卅月 HDR \(HDR Vision\) · Copyright \(c\) 2026 卅月 · Source licensed under MIT \(see LICENSE\) · Name and logo reserved · https:\/\/skiqing\.github\.io\/sanyue-hdr\/ -->/,
    'popup.html 需在 doctype 后带版权横幅');
});

// ---------- 方案 A：MIT + 署名/名称保留 + 第三方边界 + 免责（不再与 MIT 冲突） ----------
test('行为：README 许可与版权段与方案 A 一致（MIT 授予完整，不再写禁止商业售卖）', () => {
  const readme = read('README.md');
  const at = readme.indexOf('## 许可与版权');
  assert.ok(at > 0, 'README 缺「许可与版权」段');
  const next = readme.indexOf('\n## ', at + 5);
  const sec = readme.slice(at, next > 0 ? next : undefined);
  assert.match(sec, /Copyright © 2026 卅月 · 除本声明明确授予的权利外，保留所有权利/);
  assert.match(sec, /本扩展源代码以 \*\*MIT 许可\*\*发布（全文见 `LICENSE`）/);
  assert.match(sec, /可自由使用、复制、修改、合并、发布、再许可及\/或销售/);
  assert.match(sec, /保留版权声明与许可声明/);
  assert.match(sec, /不得删除、遮蔽或篡改作者署名「卅月」/);
  assert.match(sec, /不得声称原创/);
  assert.match(sec, /「卅月 HDR」「HDR Vision」名称与图标仅指本仓库的官方发布/);
  assert.match(sec, /第三方组件按其各自许可证执行（见 `THIRD_PARTY_NOTICES\.md`）/);
  assert.match(sec, /按「现状」提供，不附带任何明示或默示担保/);
  assert.ok(!/禁止商业售卖/.test(sec), 'MIT 已授予销售权，不得再写“禁止商业售卖”（自相矛盾）');
  assert.ok(!/原样转载/.test(sec), '旧口径“仅原样转载”已被方案 A 取代');
  assert.equal(pkg.license, 'MIT', 'package.json 需声明 license: MIT');
  // 第 7 行摘要句与正文口径一致（不再写“转载请注明出处”这种超出 MIT 的要求）
  assert.match(readme, /源代码以 MIT 许可发布（见 LICENSE）/);
  assert.ok(!/转载请注明出处/.test(readme), 'MIT 只要求保留版权与许可声明，不要求“注明出处”');
});
