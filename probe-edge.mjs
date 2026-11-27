import fs from 'fs';
import readline from 'readline';

const f = 'C:/Users/74048/.workbuddy/projects/c-Users-74048-WorkBuddy-2026-11-19-23-14-19/72c5e353-378c-4487-b71c-ac449a92e176.jsonl';
const rl = readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity });
const keep = [];
for await (const line of rl) {
  if (!line.trim()) continue;
  let o; try { o = JSON.parse(line); } catch { continue; }
  if (o.type !== 'message') continue;
  const c = o.content || o.message?.content;
  const role = o.role || o.message?.role;
  let text = '';
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) for (const p of c) if (p.text) text += p.text;
  if (!text.trim()) continue;
  keep.push({ t: o.timestamp, role, text });
}
keep.sort((a, b) => (a.t || 0) - (b.t || 0));
const cut = new Date('2026-11-27T23:10:00+08:00').getTime();
const asst = keep.filter((m) => m.role === 'assistant' && m.t < cut);
for (const m of asst.slice(-2)) {
  console.log('=== assistant @' + new Date(m.t).toLocaleString('zh-CN') + ' ===');
  console.log(m.text.slice(0, 4000));
  console.log();
}
