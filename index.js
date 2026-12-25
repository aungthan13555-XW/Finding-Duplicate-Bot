const { Telegraf, Markup } = require('telegraf');
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const unzipper = require('unzipper');
const cheerio = require('cheerio');
const sharp = require('sharp');
const Database = require('better-sqlite3');

const TOKEN = process.env.BOT_TOKEN;
const GROUP_IDS = new Set((process.env.GROUP_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
const DATA_DIR = process.env.DATA_DIR || '/data';
const DB_PATH = path.join(DATA_DIR, 'finding-duplicate.sqlite');
const TIMEZONE = 'Asia/Yangon';
const PORT = Number(process.env.PORT || 3000);
const IMPORT_SECRET = process.env.IMPORT_SECRET || '';

if (!TOKEN) throw new Error('BOT_TOKEN is required');
if (!GROUP_IDS.size) throw new Error('GROUP_IDS is required (comma-separated Telegram chat IDs)');
if (!ADMIN_IDS.size) throw new Error('ADMIN_IDS is required (comma-separated Telegram user IDs)');
if (!IMPORT_SECRET || IMPORT_SECRET.length < 16) throw new Error('Set IMPORT_SECRET to a random string of at least 16 characters');
fs.mkdirSync(DATA_DIR, { recursive: true });
const IMPORT_DIR = path.join(DATA_DIR, 'imports');
fs.mkdirSync(IMPORT_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.exec(`
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 chat_id TEXT NOT NULL, chat_title TEXT, message_id TEXT, user_id TEXT, user_name TEXT,
 message_date INTEGER, text TEXT, phone_keys TEXT, username_keys TEXT, text_key TEXT,
 image_key TEXT, nickname_keys TEXT DEFAULT '[]', whatsapp_keys TEXT DEFAULT '[]', age_keys TEXT DEFAULT '[]', address_keys TEXT DEFAULT '[]', source TEXT DEFAULT 'live', imported_at INTEGER, submission_key TEXT,
 UNIQUE(chat_id, message_id, source)
);
CREATE INDEX IF NOT EXISTS idx_phone ON messages(phone_keys);
CREATE INDEX IF NOT EXISTS idx_username ON messages(username_keys);
CREATE INDEX IF NOT EXISTS idx_nickname ON messages(nickname_keys);
CREATE INDEX IF NOT EXISTS idx_whatsapp ON messages(whatsapp_keys);
CREATE INDEX IF NOT EXISTS idx_textkey ON messages(text_key);
CREATE INDEX IF NOT EXISTS idx_imagekey ON messages(image_key);
CREATE TABLE IF NOT EXISTS reviews (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 first_message_id INTEGER NOT NULL, duplicate_message_id INTEGER NOT NULL,
 match_types TEXT NOT NULL, status TEXT DEFAULT 'pending',
 created_at INTEGER NOT NULL, reviewed_by TEXT, reviewed_at INTEGER,
 UNIQUE(first_message_id, duplicate_message_id)
);
CREATE TABLE IF NOT EXISTS imports (
 id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, filename TEXT,
 imported_count INTEGER DEFAULT 0, duplicate_count INTEGER DEFAULT 0,
 imported_at INTEGER NOT NULL
);
`);

for (const [column, definition] of [['nickname_keys', "TEXT DEFAULT '[]'"], ['whatsapp_keys', "TEXT DEFAULT '[]'"], ['age_keys', "TEXT DEFAULT '[]'"], ['address_keys', "TEXT DEFAULT '[]'"], ['submission_key', "TEXT"]]) {
 try { db.exec(`ALTER TABLE messages ADD COLUMN ${column} ${definition}`); }
 catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
}

const bot = new Telegraf(TOKEN);

const insertMessage = db.prepare(`INSERT OR IGNORE INTO messages
(chat_id,chat_title,message_id,user_id,user_name,message_date,text,phone_keys,username_keys,text_key,image_key,nickname_keys,whatsapp_keys,age_keys,address_keys,source,imported_at,submission_key)
VALUES (@chat_id,@chat_title,@message_id,@user_id,@user_name,@message_date,@text,@phone_keys,@username_keys,@text_key,@image_key,@nickname_keys,@whatsapp_keys,@age_keys,@address_keys,@source,@imported_at,@submission_key)`);
const upsertHistoryMessage = db.prepare(`INSERT INTO messages
(chat_id,chat_title,message_id,user_id,user_name,message_date,text,phone_keys,username_keys,text_key,image_key,nickname_keys,whatsapp_keys,age_keys,address_keys,source,imported_at,submission_key)
VALUES (@chat_id,@chat_title,@message_id,@user_id,@user_name,@message_date,@text,@phone_keys,@username_keys,@text_key,@image_key,@nickname_keys,@whatsapp_keys,@age_keys,@address_keys,@source,@imported_at,@submission_key)
ON CONFLICT(chat_id,message_id,source) DO UPDATE SET
 chat_title=excluded.chat_title, user_name=excluded.user_name, message_date=excluded.message_date,
 text=excluded.text, phone_keys=excluded.phone_keys, username_keys=excluded.username_keys,
 text_key=excluded.text_key, image_key=excluded.image_key,
 nickname_keys=excluded.nickname_keys, whatsapp_keys=excluded.whatsapp_keys, age_keys=excluded.age_keys, address_keys=excluded.address_keys,
 imported_at=excluded.imported_at, submission_key=excluded.submission_key`);
const insertReview = db.prepare(`INSERT OR IGNORE INTO reviews
(first_message_id,duplicate_message_id,match_types,created_at) VALUES (?,?,?,?)`);

function escapeHtml(s='') {
 return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
// Remove literal escaped newline sequences from imported historical fields before display.
function cleanDisplayText(value='') {
 return String(value ?? '')
  .replace(/\\\\r\\\\n|\\\\n|\\\\r/g, ' ')
  .replace(/[\\r\\n]+/g, ' ')
  .replace(/\\s+/g, ' ')
  .trim();
}
function historySenderLink(row) {
 const label = escapeHtml(cleanDisplayText(row.user_name || '未知员工'));
 const url = messageLink(row);
 return url ? `<a href="${url}">${label}</a>` : label;
}
function normalizeText(s='') {
 return String(s).normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g,' ')
  .replace(/[^\p{L}\p{N}@+]/gu,' ').replace(/\s+/g,' ').trim();
}
function extractPhones(s='') {
 const cleaned=String(s||'')
  .replace(/@[A-Za-z0-9_]{4,32}/g,' ')
  .replace(/(?:finding\s*id|telegram\s*id|employee\s*id|user\s*id|record\s*id|age)\s*[:：=]\s*[+\d][\d\s().-]*/ig,' ')
  .replace(/(?:add\s*date|date)\s*[:：=]\s*\d{1,4}[./-]\d{1,2}[./-]\d{1,4}/ig,' ');
 const matches=cleaned.match(/(?:\+\s*\d[\d\s().-]{6,}\d|\b\d[\d\s().-]{7,}\d\b)/g)||[];
 return [...new Set(matches.map(v=>v.replace(/\D/g,'')).filter(v=>v.length>=8&&v.length<=15))].sort();
}

function extractWhatsAppPhones(s='') {
 const text=String(s||''), out=[];
 const re=/(?:whats\s*app(?:\s*(?:number|no\.?))?|whatsapp|wa\s*(?:number|no\.?))/ig;
 let m;
 while((m=re.exec(text))) {
  const tail=text.slice(m.index+m[0].length,Math.min(text.length,m.index+m[0].length+100));
  for(const n of (tail.match(/(?:\+?\d[\d\s().-]{6,}\d)/g)||[])) {
   const d=n.replace(/\D/g,''); if(d.length>=8&&d.length<=15) out.push(d);
  }
 }
 return [...new Set(out)].sort();
}
function extractNicknames(s='') {
 const text=String(s||'').replace(/\u00a0/g,' ');
 const labels=/(?:client'?s?\s*name|customer'?s?\s*name|customer\s*nickname|nickname|nick\s*name|客户姓名|客户昵称|姓名|昵称)\s*[:：=]\s*/ig;
 const nextField=/\s+(?=(?:add\s*date|contact\s*(?:number|no\.?)|phone|whatsapp|client'?s?\s*(?:age|gender|occupation|username|name)|customer'?s?\s*(?:age|gender|username|name)|current\s*city|clients?\s*hobbies|marital\s*status|finding\s*(?:id|username)|address|location)\s*[:：=])/ig;
 const out=[]; let m;
 while((m=labels.exec(text))) {
  const rest=text.slice(labels.lastIndex); nextField.lastIndex=0; const stop=nextField.exec(rest);
  let value=(stop?rest.slice(0,stop.index):rest.split(/[\r\n,，;；|]/,1)[0])
   .replace(/^[\s:：=—-]+|[\s:：=—-]+$/g,'').trim().replace(/\s+/g,' ').slice(0,60);
  if(value&&!/^not\s*(found|available)$/i.test(value)) out.push(value.toLowerCase());
 }
 if(!out.length && extractAges(text).length) {
  const lines=text.split(/[\r\n]+/).map(x=>x.trim()).filter(Boolean);
  const candidate=lines.find(x=>x && !/@[A-Za-z0-9_]{4,32}/.test(x)
   && !/^(?:age\s*[:：]?\s*)?\d{2,3}$/i.test(x)
   && !/(?:\+?\d[\d\s().-]{6,}\d)/.test(x)
   && !/^https?:\/\//i.test(x));
  if(candidate && candidate.length<=60 && !extractUsernames(text).length) out.push(candidate.toLowerCase());
 }
 return [...new Set(out)].sort();
}

function extractAges(s='') {
 const text=String(s||'').replace(/@[A-Za-z0-9_]{4,32}/g,' ');
 const out=[];
 const labeled=/(?:client'?s?\s*age|customer'?s?\s*age|age)\s*[:：=]?\s*(\d{1,3})/ig;
 let m;
 while((m=labeled.exec(text))) { const n=Number(m[1]); if(n>=18&&n<=110) out.push(String(n)); }
 if(!out.length) {
  for(const line of text.split(/[\r\n]+/)) {
   const v=line.trim().match(/^(?:age\s*[:：]?\s*)?(\d{2,3})$/i);
   if(v) { const n=Number(v[1]); if(n>=18&&n<=110) out.push(String(n)); }
  }
 }
 return [...new Set(out)].sort();
}

function extractAddresses(s='') {
 const text=String(s||'');
 const labels=/(?:current\s*city(?:\s*of\s*residence\/country)?|city|country|address|location|居住城市|地址|国家)\s*[:：=]\s*/ig;
 const out=[]; let m;
 while((m=labels.exec(text))) {
  const tail=text.slice(labels.lastIndex);
  const stop=tail.search(/\s+(?=(?:client'?s?\s*(?:name|age|occupation)|customer'?s?\s*(?:name|age)|contact\s*(?:number|no\.?)|phone|whatsapp|marital\s*status|finding\s*id|total\s*finding)\s*[:：=])/i);
  let v=(stop>=0?tail.slice(0,stop):tail.split(/[\r\n;；|]/,1)[0]).trim().replace(/\s+/g,' ').toLowerCase();
  if(v) out.push(v.slice(0,100));
 }
 // Compact legacy format: name / age / location on separate lines.
 if(!out.length && extractAges(text).length) {
  const lines=text.split(/[\r\n]+/).map(x=>x.trim()).filter(Boolean)
   .filter(x=>!/@[A-Za-z0-9_]{4,32}/.test(x))
   .filter(x=>!/(?:\+?\d[\d\s().-]{6,}\d)/.test(x))
   .filter(x=>!/^(?:age\s*[:：]?\s*)?\d{2,3}$/i.test(x))
   .filter(x=>!/^https?:\/\//i.test(x));
  const ageLine=text.split(/[\r\n]+/).findIndex(x=>/^(?:age\s*[:：]?\s*)?\d{2,3}$/i.test(x.trim()));
  if(ageLine>=0) {
   const candidate=lines[0];
   const last=lines[lines.length-1];
   if(last && last.length<=80) out.push(last.toLowerCase());
  }
 }
 return [...new Set(out)].sort();
}

function extractUsernames(s='') {
 const found = String(s).match(/@[A-Za-z0-9_]{4,32}/g) || [];
 return [...new Set(found.map(v => v.slice(1).toLowerCase()))].sort();
}
function hashText(s='') {
 const n=normalizeText(s);
 return n.length >= 30 ? crypto.createHash('sha256').update(n).digest('hex') : '';
}
function makeRecord({chatId,chatTitle,messageId,userId,userName,date,text,imageKey='',source='live',submissionKey=''}) {
 return {
  chat_id:String(chatId), chat_title:chatTitle||'', message_id:String(messageId||''),
  user_id:String(userId||''), user_name:userName||'Unknown',
  message_date:Number(date)||Math.floor(Date.now()/1000), text:text||'',
  phone_keys:JSON.stringify(extractPhones(text)), whatsapp_keys:JSON.stringify(extractWhatsAppPhones(text)),
  nickname_keys:JSON.stringify(extractNicknames(text)), username_keys:JSON.stringify(extractUsernames(text)),
  age_keys:JSON.stringify(extractAges(text)), address_keys:JSON.stringify(extractAddresses(text)),
  text_key:hashText(text), image_key:imageKey||'', source, imported_at:Math.floor(Date.now()/1000), submission_key:submissionKey||String(messageId||'')
 };
}
function overlapJson(a,b) {
 try { const aa=JSON.parse(a||'[]'), bb=new Set(JSON.parse(b||'[]')); return aa.some(x=>bb.has(x)); }
 catch { return false; }
}
function matchTypes(a,b) {
 const out=[];
 if (overlapJson(a.phone_keys,b.phone_keys)) out.push('Phone');
 if (overlapJson(a.whatsapp_keys,b.whatsapp_keys)) out.push('WhatsApp');
 if (overlapJson(a.nickname_keys,b.nickname_keys)) out.push('Nickname');
 if (overlapJson(a.username_keys,b.username_keys)) out.push('Username');
 if (overlapJson(a.age_keys,b.age_keys) && overlapJson(a.address_keys,b.address_keys)) out.push('Age + Address');
 if (a.text_key && a.text_key===b.text_key) out.push('Text');
 if (a.image_key && b.image_key && imageDistance(a.image_key,b.image_key)<=8) out.push('Image');
 return out;
}
function imageDistance(a,b) {
 if (!/^[0-9a-f]{16}$/i.test(a)||!/^[0-9a-f]{16}$/i.test(b)) return 999;
 let x=BigInt('0x'+a)^BigInt('0x'+b), n=0;
 while(x){ n++; x &= x-1n; }
 return n;
}
async function imageHash(buffer) {
 const {data,info}=await sharp(buffer).resize(9,8,{fit:'fill'}).greyscale().raw().toBuffer({resolveWithObject:true});
 let bits=0n, bit=0n;
 for(let y=0;y<8;y++) for(let x=0;x<8;x++,bit++) if(data[y*info.width+x]>data[y*info.width+x+1]) bits|=(1n<<bit);
 return bits.toString(16).padStart(16,'0');
}
function normalizedTitle(value='') {
 return String(value||'').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g,'');
}
function editDistance(a,b) {
 const prev=Array.from({length:b.length+1},(_,i)=>i);
 for(let i=1;i<=a.length;i++) {
  let diagonal=prev[0]; prev[0]=i;
  for(let j=1;j<=b.length;j++) {
   const above=prev[j];
   prev[j]=Math.min(prev[j]+1,prev[j-1]+1,diagonal+(a[i-1]===b[j-1]?0:1));
   diagonal=above;
  }
 }
 return prev[b.length];
}
function isFindingPlaceTitle(value='') {
 const n=normalizedTitle(value);
 if(n.includes('findingplace') || n.includes('fidingplace') || n.includes('fidigplace')) return true;
 // Telegram HTML export titles may have spaces inserted inside words by the export/parser.
 return n.length>=9 && n.length<=16 && editDistance(n,'findingplace')<=2;
}
function isOldClientTitle(value='') {
 const n=normalizedTitle(value);
 if(n.includes('checkclientold') || n.includes('oldclient')) return true;
 if(n.endsWith('old')) return editDistance(n.slice(0,-3),'checkclient')<=2;
 return n.includes('checkclient') && n.includes('old');
}
function canonicalChatTitle(row) {
 const raw=cleanDisplayText(row.chat_title || '');
 if(isFindingPlaceTitle(raw)) return 'Finding Place（资源聊天群）';
 if(isOldClientTitle(raw)) return 'Check Client（Old）（老资源查询）';
 return raw;
}
function messageLink(row) {
 const rawId=String(row.chat_id || '');
 const rawMessageId=String(row.message_id || '').split(':')[0];
 // Accept IDs already stored by earlier imports as "message123"/"message-123".
 const messageMatch=rawMessageId.match(/^message-?(\d+)$/i) || rawMessageId.match(/^(\d+)$/);
 const messageId=messageMatch ? messageMatch[1] : '';
 if(!messageId) return '';
 if(rawId.startsWith('-100')) return `https://t.me/c/${rawId.slice(4)}/${messageId}`;
 // Imported Telegram Desktop HTML rows have synthetic chat IDs ("html:<title>").
 // Map their normalized/exported title to the actual private supergroup ID.
 const title=String(row.chat_title || '');
 let sourceId='';
 // Verified from the Telegram group profile screenshots:
 // Finding Place = 3685240255; Check Client (Old) = 3785802379.
 if(isFindingPlaceTitle(title)) sourceId='-1003685240255';
 else if(isOldClientTitle(title)) sourceId='-1003785802379';
 return sourceId ? `https://t.me/c/${sourceId.slice(4)}/${messageId}` : '';
}
function fmtDate(ts) {
 return new Intl.DateTimeFormat('en-CA',{timeZone:TIMEZONE,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ts*1000));
}
function createReview(first, dup, types) {
 const result=insertReview.run(first.id,dup.id,types.join(' + '),Math.floor(Date.now()/1000));
 return result.changes ? Number(result.lastInsertRowid) : 0;
}
function sendConsolidatedAdminNotice(matches, representative, reviewId) {
 if(!matches.length||!reviewId) return;
 const phones=JSON.parse(representative.phone_keys||'[]');
 const names=JSON.parse(representative.nickname_keys||'[]');
 const ages=JSON.parse(representative.age_keys||'[]');
 const whats=JSON.parse(representative.whatsapp_keys||'[]');
 const types=[...new Set(matches.flatMap(x=>x.types))];
 // Each history item is formatted on separate lines. Sender name links directly to the
 // original message in the source supergroup when Telegram provides a message permalink.
 const rows=matches.slice(0,8).map((x,i)=>{
  const historyUrl=messageLink(x.first);
  const historyLink=historyUrl ? `\n🔗 <a href="${historyUrl}">查看历史记录</a>` : '';
  return `${i+1}. 👤 ${historySenderLink(x.first)}\n📅 ${fmtDate(x.first.message_date)}\n🏷️ ${escapeHtml(canonicalChatTitle(x.first))}${historyLink}`;
 }).join('\n\n');
 const currentUrl=messageLink(representative);
 const currentLink=currentUrl ? `\n🔗 <a href="${currentUrl}">查看本次提交</a>` : '';
 const text=`⚠️ <b>检测到重复客户</b> ⚠️

<b>客户资料：</b>
📞 手机号码：<code>${escapeHtml(phones.join('、')||'未识别')}</code>
👤 客户昵称：${escapeHtml(names.join('、')||'未识别')}
🎂 年龄：${escapeHtml(ages.join('、')||'未识别')}
📱 WhatsApp：<code>${escapeHtml(whats.join('、')||'未识别')}</code>

<b>历史重复记录（${matches.length} 条）：</b>
${rows}

<b>本次提交：</b>
👤 提交人：${escapeHtml(cleanDisplayText(representative.user_name))}
📅 日期：${fmtDate(representative.message_date)}
🏷️ 群组：${escapeHtml(canonicalChatTitle(representative))}${currentLink}`;
 const keyboard=Markup.inlineKeyboard([
  [Markup.button.callback('✅ 确认重复','review:dup:'+reviewId),Markup.button.callback('❌ 不是重复','review:no:'+reviewId)],
  [Markup.button.callback('🗑️ 确认并删除本次全部消息','review:del:'+reviewId)]
 ]);
 for(const admin of ADMIN_IDS) bot.telegram.sendMessage(admin,text,{parse_mode:'HTML',disable_web_page_preview:true,...keyboard})
  .catch(e=>console.error('管理员私聊通知失败',String(admin),e.message));
}
function sendGroupDuplicateAlert(matches, representative) {
 if(!matches.length) return;
 const chat=String(representative.chat_id||'');
 if(!GROUP_IDS.has(chat)) { console.error('重复客户群通知跳过：提交群不在 GROUP_IDS',chat); return; }
 const phones=JSON.parse(representative.phone_keys||'[]');
 const names=JSON.parse(representative.nickname_keys||'[]');
 const ages=JSON.parse(representative.age_keys||'[]');
 const whats=JSON.parse(representative.whatsapp_keys||'[]');
 const types=[...new Set(matches.flatMap(x=>x.types))];
 const history=matches.slice(0,5).map((x,i)=>{
  const historyUrl=messageLink(x.first);
  const historyLink=historyUrl ? `\n🔗 <a href="${historyUrl}">查看历史记录</a>` : '';
  return `${i+1}. 👤 ${historySenderLink(x.first)}\n📅 ${fmtDate(x.first.message_date)}\n🏷️ ${escapeHtml(canonicalChatTitle(x.first))}${historyLink}`;
 }).join('\n\n');
 const currentUrl=messageLink(representative);
 const currentLink=currentUrl ? `\n🔗 <a href="${currentUrl}">查看本次提交</a>` : '';
 const text=`⚠️ <b>检测到重复客户</b> ⚠️

<b>客户资料：</b>
📞 手机号码：<code>${escapeHtml(phones.join('、')||'未识别')}</code>
👤 客户昵称：${escapeHtml(names.join('、')||'未识别')}
🎂 年龄：${escapeHtml(ages.join('、')||'未识别')}
📱 WhatsApp：<code>${escapeHtml(whats.join('、')||'未识别')}</code>

<b>历史重复记录（${matches.length} 条）：</b>
${history}

<b>本次提交：</b>
👤 提交人：${escapeHtml(cleanDisplayText(representative.user_name))}
📅 日期：${fmtDate(representative.message_date)}
🏷️ 群组：${escapeHtml(canonicalChatTitle(representative))}${currentLink}`;
 bot.telegram.sendMessage(chat,text,{parse_mode:'HTML',disable_web_page_preview:true})
  .then(()=>console.log('重复客户群通知已发送',chat,'匹配历史记录数',matches.length))
  .catch(e=>console.error('重复客户群通知发送失败',chat,e.message));
}

function findCandidates(record) {
 const clauses=[], args=[];
 for(const v of JSON.parse(record.phone_keys||'[]')) { clauses.push('phone_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 for(const v of JSON.parse(record.username_keys||'[]')) { clauses.push('username_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 for(const v of JSON.parse(record.nickname_keys||'[]')) { clauses.push('nickname_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 for(const v of JSON.parse(record.whatsapp_keys||'[]')) { clauses.push('whatsapp_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 for(const v of JSON.parse(record.age_keys||'[]')) { clauses.push('age_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 if(record.text_key) { clauses.push('text_key=?'); args.push(record.text_key); }
 let candidates=clauses.length
  ? db.prepare('SELECT * FROM messages WHERE '+clauses.join(' OR ')+' ').all(...args)
  : [];
 // A perceptual hash can differ in any bit position, so prefix-bucketing can miss valid matches.
 // Scan stored image hashes separately; the expected historical index is modest enough for this.
 if(record.image_key) {
  const imageRows=db.prepare("SELECT * FROM messages WHERE image_key<>''").all();
  const seen=new Set(candidates.map(r=>r.id));
  for(const row of imageRows) if(!seen.has(row.id) && imageDistance(row.image_key,record.image_key)<=8) candidates.push(row);
 }
 return candidates.filter(r =>
  overlapJson(r.phone_keys,record.phone_keys) ||
  overlapJson(r.whatsapp_keys,record.whatsapp_keys) ||
  overlapJson(r.nickname_keys,record.nickname_keys) ||
  overlapJson(r.username_keys,record.username_keys) ||
  (overlapJson(r.age_keys,record.age_keys) && overlapJson(r.address_keys,record.address_keys)) ||
  (record.text_key && r.text_key===record.text_key) ||
  (record.image_key && r.image_key && imageDistance(r.image_key,record.image_key)<=8)
 );
}
function saveAndCompareBatch(records) {
 const inserted=[];
 for(const record of records) {
  const result=insertMessage.run(record);
  if(!result.changes) continue;
  const current=db.prepare('SELECT * FROM messages WHERE chat_id=? AND message_id=? AND source=?')
   .get(record.chat_id,record.message_id,record.source);
  if(current) inserted.push(current);
 }
 if(!inserted.length) return 0;
 const byHistory=new Map();
 for(const current of inserted) {
  for(const candidate of findCandidates(current)) {
   if(candidate.id===current.id || candidate.source!=='history') continue;
   const types=matchTypes(candidate,current);
   if(!types.length) continue;
   const key=String(candidate.id);
   if(!byHistory.has(key)) byHistory.set(key,{first:candidate,types:new Set()});
   for(const t of types) byHistory.get(key).types.add(t);
  }
 }
 const representative=inserted[0];
 const matches=[];
 let reviewId=0;
 for(const item of byHistory.values()) {
  const types=[...item.types];
  const id=createReview(item.first,representative,types);
  if(id) { if(!reviewId) reviewId=id; matches.push({first:item.first,types}); }
 }
 if(matches.length) {
  sendConsolidatedAdminNotice(matches,representative,reviewId);
  sendGroupDuplicateAlert(matches,representative);
 }
 return matches.length;
}
const albumBuffers=new Map();
async function createLiveRecord(ctx,m,text,submissionKey) {
 let imageKey='';
 const imageFile=m.photo?.length?m.photo[m.photo.length-1]:(m.document?.mime_type?.startsWith('image/')?m.document:null);
 if(imageFile) {
  try {
   const file=await ctx.telegram.getFileLink(imageFile.file_id);
   const response=await fetch(file.href);
   if(response.ok) imageKey=await imageHash(Buffer.from(await response.arrayBuffer()));
  } catch(e) { console.error('Live image hash failed:',e.message); }
 }
 const from=m.from||{};
 return makeRecord({chatId:ctx.chat.id,chatTitle:ctx.chat.title,messageId:m.message_id,userId:from.id,
  userName:[from.first_name,from.last_name].filter(Boolean).join(' ')||from.username||'Unknown',
  date:m.date,text,imageKey,source:'live',submissionKey});
}
async function processIncomingBatch(ctx,messages,submissionKey) {
 const historyCount=db.prepare("SELECT count(*) n FROM messages WHERE source='history'").get().n;
 if(!historyCount) {
  console.error('BLOCKED: no historical records indexed; import the Telegram history ZIP first.');
  await ctx.reply('⚠️ 历史记录尚未同步完成，本条资料暂不进行重复检测。请管理员先导入历史记录 ZIP。').catch(()=>{});
  return;
 }
 const combinedText=messages.map(m=>m.caption||m.text||'').filter(Boolean).join('\n');
 const records=[];
 for(const m of messages) records.push(await createLiveRecord(ctx,m,combinedText,submissionKey));
 try { saveAndCompareBatch(records); } catch(e) { console.error('Message indexing error:',e); }
}
bot.on('message',async(ctx,next)=>{
 const chatId=String(ctx.chat.id);
 if(!GROUP_IDS.has(chatId)) return next();
 const m=ctx.message;
 if(m.media_group_id) {
  const key=chatId+':'+m.media_group_id;
  let bucket=albumBuffers.get(key);
  if(!bucket) { bucket={ctx,messages:[],timer:null}; albumBuffers.set(key,bucket); }
  bucket.messages.push(m);
  if(bucket.timer) clearTimeout(bucket.timer);
  bucket.timer=setTimeout(async()=>{
   albumBuffers.delete(key);
   await processIncomingBatch(bucket.ctx,bucket.messages,String(m.media_group_id));
  },3000);
  return next();
 }
 await processIncomingBatch(ctx,[m],String(m.message_id));
 return next();
});

function upsertHistoryRecord(record) {
 upsertHistoryMessage.run(record);
 return 0;
}

// Telegram Desktop HTML export parser
function htmlText($, node) {
 const el=$(node).find('.text').first();
 return el.length ? el.text().replace(/\u00a0/g,' ').trim() : '';
}
async function importHtmlExport(zipPath, filename, progress) {
 const work=path.join(IMPORT_DIR,'work-'+Date.now());
 fs.mkdirSync(work,{recursive:true});
 try {
  await fs.createReadStream(zipPath).pipe(unzipper.Extract({path:work})).promise();
  const htmlFiles=[];
  const walk=d=>{ for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name); if(e.isDirectory())walk(p); else if(/^messages\d*\.html$/i.test(e.name))htmlFiles.push(p);} };
  walk(work);
  htmlFiles.sort((a,b)=>{
   const n=p=>{const m=path.basename(p).match(/^messages(\d*)\.html$/i);return m[1]?Number(m[1]):1;};
   return n(a)-n(b);
  });
  if(!htmlFiles.length) throw new Error('No messages*.html found. Please export Telegram Desktop in HTML format.');
  let imported=0, duplicateCount=0, pages=0, mediaHashed=0, skipped=0;
  const imageCache=new Map();
  const imagePathFor=(relative,htmlPath)=>{
   const clean=String(relative||'').split(/[?#]/)[0].replace(/\\/g,'/');
   if(!clean || clean.startsWith('/') || clean.includes('..')) return null;
   let p=path.resolve(path.dirname(htmlPath),clean);
   return p.startsWith(path.resolve(work)+path.sep) && fs.existsSync(p) ? p : null;
  };
  for(const file of htmlFiles) {
   const raw=fs.readFileSync(file,'utf8');
   const $=cheerio.load(raw);
   const title=$('.page_header .text.bold').first().text().trim() || path.basename(work);
   let previousSender='Unknown';
   const messages=$('.history .message.default');
   for(let i=0;i<messages.length;i++) {
    const node=messages[i], el=$(node);
    const rawMessageId=String(el.attr('id')||'');
    // Telegram Desktop exports commonly use both "message123" and "message-123".
    const idMatch=rawMessageId.match(/^message-?(\d+)(?:$|[-_])/i) || rawMessageId.match(/(\d+)/);
    const id=idMatch ? idMatch[1] : '';
    const dateTitle=el.find('.date[title]').first().attr('title')||'';
    const dm=dateTitle.match(/(\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2})/);
    const ts=dm ? Math.floor(Date.parse(dm[1].replace(/^(\d{2})\.(\d{2})\.(\d{4})/,'$2/$1/$3')+' UTC')/1000) : 0;
    const sender=el.find('.from_name').first().text().trim();
    if(sender) previousSender=sender;
    const text=htmlText($,node);
    const photoLinks=[];
    el.find('.photo_wrap').each((_,a)=>photoLinks.push($(a).attr('href')));
    // Include file/image links as a possible image source, but ignore audio/video.
    if(!photoLinks.length) el.find('a.media').each((_,a)=>{
      const href=$(a).attr('href')||'';
      if(/\.(jpe?g|png|webp)$/i.test(href)) photoLinks.push(href);
    });
    let keys=[];
    for(const rel of photoLinks) {
     const abs=imagePathFor(rel,file);
     if(!abs) continue;
     if(!imageCache.has(abs)) {
      try { imageCache.set(abs,await imageHash(fs.readFileSync(abs))); mediaHashed++; }
      catch { imageCache.set(abs,''); }
     }
     const h=imageCache.get(abs); if(h) keys.push(h);
    }
    const uniqueKeys=[...new Set(keys)];
    // Each message with multiple images gets one row per image to preserve all image matches.
    const chatKey='html:'+title;
    const base=makeRecord({chatId:chatKey,chatTitle:title,messageId:id,userId:'',userName:previousSender,date:ts,
      text,imageKey:uniqueKeys[0]||'',source:'history'});
    const created=upsertHistoryRecord(base); imported++; duplicateCount+=created;
    for(let k=1;k<uniqueKeys.length;k++) {
     const extra={...base,message_id:`${id}:img${k}`,image_key:uniqueKeys[k]};
     duplicateCount+=upsertHistoryRecord(extra);
    }
    if(!text && !uniqueKeys.length) skipped++;
   }
   pages++;
   if(progress && pages%2===0) await progress(`Processed ${pages}/${htmlFiles.length} HTML pages; ${imported} messages indexed.`);
  }
  db.prepare('INSERT INTO imports(chat_id,filename,imported_count,duplicate_count,imported_at) VALUES (?,?,?,?,?)')
   .run('html-export',filename,imported,duplicateCount,Math.floor(Date.now()/1000));
  return {imported,duplicateCount,pages,mediaHashed,skipped};
 } finally {
  fs.rmSync(work,{recursive:true,force:true});
 }
}

// Upload page: large files bypass Telegram Bot API's file-download size limit.
const app=express();
const upload=multer({dest:IMPORT_DIR,limits:{fileSize:1024*1024*1024}});
app.get('/',(req,res)=>res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Finding Duplicate Import</title>
<style>body{font:16px Arial;max-width:620px;margin:50px auto;padding:20px;background:#111;color:#eee}input,button{padding:12px;margin:10px 0;width:100%;box-sizing:border-box}button{background:#d5ad55;border:0;font-weight:bold;cursor:pointer}</style>
<h2>X-WALLET Finding Duplicate Bot</h2><p>Upload the Telegram Desktop HTML export ZIP (up to 1 GB).</p>
<form method="post" action="/import" enctype="multipart/form-data">
<label>Import Secret</label><input name="secret" type="password" required>
<label>Telegram export ZIP</label><input name="archive" type="file" accept=".zip,application/zip" required>
<button type="submit">Upload and Import History</button></form>`));
app.post('/import',upload.single('archive'),async(req,res)=>{
 if(!req.body || req.body.secret!==IMPORT_SECRET){ if(req.file)fs.rmSync(req.file.path,{force:true}); return res.status(403).send('Invalid import secret'); }
 if(!req.file) return res.status(400).send('ZIP file required');
 res.type('html').send('<meta charset="utf-8"><h2>Import started</h2><p>Processing is running. Check the Telegram bot with /status after it finishes. Do not restart the Railway service during import.</p>');
 setImmediate(async()=>{
  try {
   const result=await importHtmlExport(req.file.path,req.file.originalname);
   console.log('History import completed:',result);
   for(const admin of ADMIN_IDS) bot.telegram.sendMessage(admin,
    `✅ HTML history import completed\n\nPages: ${result.pages}\nMessages indexed: ${result.imported}\nImage files hashed: ${result.mediaHashed}\nDuplicate matches generated: ${result.duplicateCount}\nEmpty messages skipped: ${result.skipped}`).catch(()=>{});
  } catch(e) {
   console.error('History import failed:',e);
   for(const admin of ADMIN_IDS) bot.telegram.sendMessage(admin,'❌ History import failed: '+e.message).catch(()=>{});
  } finally { if(req.file)fs.rmSync(req.file.path,{force:true}); }
 });
});
app.listen(PORT,()=>console.log('Import web server listening on',PORT));

bot.action(/^review:(dup|no|del):(\d+)$/,async ctx=>{
 if(ctx.chat.type!=='private'||!ADMIN_IDS.has(String(ctx.from.id))) return ctx.answerCbQuery('Not authorized',{show_alert:true});
 const action=ctx.match[1], id=Number(ctx.match[2]);
 const review=db.prepare('SELECT * FROM reviews WHERE id=?').get(id);
 if(!review) return ctx.answerCbQuery('Review not found',{show_alert:true});
 if(review.status!=='pending') return ctx.answerCbQuery('Already reviewed',{show_alert:true});
 const row=db.prepare('SELECT * FROM messages WHERE id=?').get(review.duplicate_message_id);
 if(!row) return ctx.answerCbQuery('Duplicate message record missing',{show_alert:true});
 const key=row.submission_key||row.message_id;
 const batch=db.prepare("SELECT * FROM messages WHERE chat_id=? AND source='live' AND COALESCE(submission_key,message_id)=?")
  .all(row.chat_id,key);
 if(action==='del') {
  if(!batch.length || batch.some(x=>!x.message_id||!/^\d+$/.test(x.message_id)))
   return ctx.answerCbQuery('无法确认本次全部消息，未执行删除。',{show_alert:true});
  const failures=[];
  for(const item of batch) {
   try { await ctx.telegram.deleteMessage(item.chat_id,Number(item.message_id)); }
   catch(e) { failures.push({message_id:item.message_id,error:e.message}); }
  }
  if(failures.length) {
   console.error('Album delete incomplete',failures);
   return ctx.answerCbQuery(`删除未全部成功：成功 ${batch.length-failures.length} 条，失败 ${failures.length} 条。`,{show_alert:true});
  }
 }
 const now=Math.floor(Date.now()/1000), reviewer=String(ctx.from.id);
 const ids=batch.map(x=>x.id), placeholders=ids.map(()=>'?').join(',');
 if(action==='dup') db.prepare("UPDATE reviews SET status='confirmed_duplicate',reviewed_by=?,reviewed_at=? WHERE id=?").run(reviewer,now,id);
 if(action==='no') db.prepare("UPDATE reviews SET status='not_duplicate',reviewed_by=?,reviewed_at=? WHERE id=?").run(reviewer,now,id);
 if(action==='del') db.prepare(`UPDATE reviews SET status='confirmed_deleted',reviewed_by=?,reviewed_at=? WHERE duplicate_message_id IN (${placeholders})`).run(reviewer,now,...ids);
 await ctx.answerCbQuery('审核已保存');
 await ctx.editMessageReplyMarkup({inline_keyboard:[]}).catch(()=>{});
 await ctx.reply(action==='no'?'❌ 已标记为非重复。':action==='del'?`🗑️ 已删除本次提交的全部 ${batch.length} 条消息。`:'✅ 已确认重复。');
});

bot.command('start',ctx=>ctx.reply('Finding Duplicate Bot is online.\n\nFor history ZIP import, open the Railway public domain in a browser and use the import page. Use /status to check indexing.'));
bot.command('status',ctx=>{
 if(ctx.chat.type!=='private'||!ADMIN_IDS.has(String(ctx.from.id))) return;
 const n=db.prepare('SELECT count(*) n FROM messages').get().n;
 const h=db.prepare("SELECT count(*) n FROM messages WHERE source='history'").get().n;
 const l=db.prepare("SELECT count(*) n FROM messages WHERE source='live'").get().n;
 const last=db.prepare('SELECT filename,imported_count,imported_at FROM imports ORDER BY id DESC LIMIT 1').get();
 const r=db.prepare("SELECT count(*) n FROM reviews WHERE status='pending'").get().n;
 return ctx.reply(`📚 Historical records indexed: ${h}\n🆕 Live submissions indexed: ${l}\n📊 Total indexed: ${n}\n⏳ Pending reviews: ${r}\n${last?`Last history import: ${last.filename} (${last.imported_count} records)`:'⚠️ No history import recorded'}`);

});
bot.launch().then(()=>console.log('Finding Duplicate Bot started; groups:',[...GROUP_IDS])).catch(console.error);
process.once('SIGINT',()=>bot.stop('SIGINT'));
process.once('SIGTERM',()=>bot.stop('SIGTERM'));
