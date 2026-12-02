/**
 * verify-baseline 的纯逻辑测试。
 *
 * 为什么单独测：它现在是 `npm run check` 的一环。1.3.30 之前它硬编码引用了
 * 已删除的基线目录（1.3.17 / 1.3.19 / 1.3.22），启动即抛「基线不存在」，而当时
 * check 链不含 verify，一路绿灯发到归档才发现。
 *
 * 修好之后，「缺目录」的语义是**跳过并在报告里点名**，不是抛错、也不是当作可用。
 * 这个语义必须有断言守着 —— 否则下次改回抛错（check 直接崩）或改成静默当可用
 * （矩阵里出现空列却仍全绿），都只能靠人肉跑一遍才发现。
 *
 * 运行：node --test tools/test/*.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '../..');
const verify = require(path.join(ROOT, 'tools/verify-baseline.js'));

test('行为：缺失的基线目录被跳过，其余照常参与且保持给定顺序', () => {
  const has = (t) => t === '1.3.25' || t === '1.3.29';
  const r = verify.pickUsableTags(['1.3.17', '1.3.25', '1.3.21', '1.3.29'], has);
  // 顺序即矩阵列顺序，不能被「跳过」打乱
  assert.deepEqual(r.tags, ['1.3.25', '1.3.29']);
  assert.deepEqual(r.skipped, ['1.3.17', '1.3.21']);
});

test('行为：全部缺失时返回空列表而非抛错，由 main 统一报错', () => {
  const r = verify.pickUsableTags(['1.3.17', '1.3.22'], () => false);
  assert.deepEqual(r.tags, []);
  assert.deepEqual(r.skipped, ['1.3.17', '1.3.22']);
});

test('行为：不指定 --tags 时跟随磁盘实存目录，不内置任何默认版本', () => {
  // 写死默认值正是上一轮断裂的根因：删目录 → 启动即崩
  assert.equal(verify.parseArgs([]).tags, null);
  // 但显式指定时必须原样解析，且容忍空格
  assert.deepEqual(verify.parseArgs(['--tags', '1.3.25, 1.3.29']).tags, ['1.3.25', '1.3.29']);
  // 仓库里至少要能凑出两个可用基线，否则默认路径必然抛「可用基线不足两个」
  const tags = verify.existingTags();
  assert.ok(tags.length >= 2, '现存基线: ' + (tags.join(', ') || '无'));
});

test('行为：gate 失败会收集到 getFailedGates，供 check 链设置退出码', () => {
  assert.equal(typeof verify.getFailedGates, 'function');
  const src = fs.readFileSync(path.join(ROOT, 'tools/verify-baseline.js'), 'utf8');
  assert.match(src, /FAILED_GATES\.push\(/);
  assert.match(src, /if \(failedGates\.length\) \{[\s\S]*process\.exitCode = 1/);
  // finding 级判据仍不阻断，只收集 level !== 'finding' 的失败
  assert.match(src, /vd\.filter\(\(v\) => v\.level !== 'finding'\)/);
});
