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
 image_key TEXT, nickname_keys TEXT DEFAULT '[]', whatsapp_keys TEXT DEFAULT '[]', age_keys TEXT DEFAULT '[]', address_keys TEXT DEFAULT '[]', source TEXT DEFAULT 'live', imported_at INTEGER,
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

for (const [column, definition] of [['nickname_keys', "TEXT DEFAULT '[]'"], ['whatsapp_keys', "TEXT DEFAULT '[]'"], ['age_keys', "TEXT DEFAULT '[]'"], ['address_keys', "TEXT DEFAULT '[]'"]]) {
 try { db.exec(`ALTER TABLE messages ADD COLUMN ${column} ${definition}`); }
 catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
}

const bot = new Telegraf(TOKEN);

const insertMessage = db.prepare(`INSERT OR IGNORE INTO messages
(chat_id,chat_title,message_id,user_id,user_name,message_date,text,phone_keys,username_keys,text_key,image_key,nickname_keys,whatsapp_keys,age_keys,address_keys,source,imported_at)
VALUES (@chat_id,@chat_title,@message_id,@user_id,@user_name,@message_date,@text,@phone_keys,@username_keys,@text_key,@image_key,@nickname_keys,@whatsapp_keys,@age_keys,@address_keys,@source,@imported_at)`);
const upsertHistoryMessage = db.prepare(`INSERT INTO messages
(chat_id,chat_title,message_id,user_id,user_name,message_date,text,phone_keys,username_keys,text_key,image_key,nickname_keys,whatsapp_keys,age_keys,address_keys,source,imported_at)
VALUES (@chat_id,@chat_title,@message_id,@user_id,@user_name,@message_date,@text,@phone_keys,@username_keys,@text_key,@image_key,@nickname_keys,@whatsapp_keys,@age_keys,@address_keys,@source,@imported_at)
ON CONFLICT(chat_id,message_id,source) DO UPDATE SET
 chat_title=excluded.chat_title, user_name=excluded.user_name, message_date=excluded.message_date,
 text=excluded.text, phone_keys=excluded.phone_keys, username_keys=excluded.username_keys,
 text_key=excluded.text_key, image_key=excluded.image_key,
 nickname_keys=excluded.nickname_keys, whatsapp_keys=excluded.whatsapp_keys, age_keys=excluded.age_keys, address_keys=excluded.address_keys,
 imported_at=excluded.imported_at`);
const insertReview = db.prepare(`INSERT OR IGNORE INTO reviews
(first_message_id,duplicate_message_id,match_types,created_at) VALUES (?,?,?,?)`);

function escapeHtml(s='') {
 return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function normalizeText(s='') {
 return String(s).normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g,' ')
  .replace(/[^\p{L}\p{N}@+]/gu,' ').replace(/\s+/g,' ').trim();
}
function extractPhones(s='') {
 // Remove non-contact identifiers before scanning numbers, so Finding IDs, Telegram IDs,
 // employee IDs and ages are not accidentally indexed as customer phone numbers.
 const cleaned = String(s || '')
  .replace(/(?:finding\s*id|telegram\s*id|employee\s*id|user\s*id|record\s*id|age)\s*[:：=]\s*[+\d][\d\s().-]*/ig, ' ')
  .replace(/(?:add\s*date|date)\s*[:：=]\s*\d{1,4}[./-]\d{1,2}[./-]\d{1,4}/ig, ' ');
 const matches = cleaned.match(/(?:\+?\d[\d\s().-]{6,}\d)/g) || [];
 return [...new Set(matches.map(v => v.replace(/\D/g,'')).filter(v => v.length >= 8 && v.length <= 15))].sort();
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
 const text = String(s || '').replace(/\u00a0/g, ' ');
 const labels = /(?:client'?s?\s*name|customer'?s?\s*name|customer\s*nickname|nickname|nick\s*name|客户姓名|客户昵称|姓名|昵称)\s*[:：=]\s*/ig;
 const nextField = /\s+(?=(?:add\s*date|add\s*\(\s*ig|contact\s*(?:number|no\.?)|phone\s*(?:number|no\.?)?|whatsapp|wa\s*(?:number|no\.?)?|add\s*customer\s*method|client'?s?\s*(?:age|gender|occupation|username|name)|customer'?s?\s*(?:age|gender|occupation|username|name)|current\s*city|clients?\s*hobbies|marital\s*status|model\s*name|finding\s*(?:id|account|username)|chatter\s*username|total\s*finding\s*user|address|location)\s*[:：=])/ig;
 const out=[]; let m;
 while ((m = labels.exec(text))) {
  const rest=text.slice(labels.lastIndex); nextField.lastIndex=0; const stop=nextField.exec(rest);
  let value=(stop?rest.slice(0,stop.index):rest.split(/[\r\n,，;；|]/,1)[0])
   .replace(/^[\s:：=—-]+|[\s:：=—-]+$/g,'').trim()
   .replace(/\s+/g,' ').slice(0,60).toLowerCase();
  if(value&&!/^not\s*(found|available)$/i.test(value)) out.push(value);
 }
 // Compact Old Client caption: phone followed by a customer name and age.
 if (!out.length && extractPhones(text).length) {
  let rest=text.replace(/(?:\+?\d[\d\s().-]{6,}\d)/g,' ')
   .replace(/\b\d{1,3}\b/g,' ')
   .replace(/(?:age|address|city|country|location|phone|contact|whatsapp)\s*[:：=]?/ig,' ')
   .replace(/https?:\/\/\S+|@[A-Za-z0-9_]{4,32}/g,' ')
   .replace(/[^\p{L}\p{N}\s'-]/gu,' ')
   .replace(/\s+/g,' ').trim();
  const words=rest.split(/\s+/).filter(Boolean);
  if(words.length>=1 && words.length<=4) out.push(words.join(' ').toLowerCase());
 }
 return [...new Set(out)].sort();
}
function extractAges(s='') {
 const text=String(s||''); const out=[];
 const re=/(?:client'?s?\s*age|customer'?s?\s*age|age)\s*[:：=]?\s*(\d{1,3})/ig;
 let m; while((m=re.exec(text))) { const n=Number(m[1]); if(n>=18&&n<=110) out.push(String(n)); }
 if(!out.length && extractPhones(text).length) {
  const tail=text.replace(/(?:\+?\d[\d\s().-]{6,}\d)/g,' ');
  const nums=tail.match(/\b(1[89]|[2-9]\d|10\d|110)\b/g)||[];
  for(const n of nums) out.push(n);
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
function makeRecord({chatId,chatTitle,messageId,userId,userName,date,text,imageKey='',source='live'}) {
 return {
  chat_id:String(chatId), chat_title:chatTitle||'', message_id:String(messageId||''),
  user_id:String(userId||''), user_name:userName||'Unknown',
  message_date:Number(date)||Math.floor(Date.now()/1000), text:text||'',
  phone_keys:JSON.stringify(extractPhones(text)), whatsapp_keys:JSON.stringify(extractWhatsAppPhones(text)),
  nickname_keys:JSON.stringify(extractNicknames(text)), username_keys:JSON.stringify(extractUsernames(text)),
  age_keys:JSON.stringify(extractAges(text)), address_keys:JSON.stringify(extractAddresses(text)),
  text_key:hashText(text), image_key:imageKey||'', source, imported_at:Math.floor(Date.now()/1000)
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
function messageLink(row) {
 const id=String(row.chat_id);
 return id.startsWith('-100') ? `https://t.me/c/${id.slice(4)}/${row.message_id}` : '';
}
function fmtDate(ts) {
 return new Intl.DateTimeFormat('en-CA',{timeZone:TIMEZONE,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ts*1000));
}
function createReview(first, dup, types) {
 const result=insertReview.run(first.id,dup.id,types.join(' + '),Math.floor(Date.now()/1000));
 if (!result.changes) return;
 const reviewId=Number(result.lastInsertRowid);
 const firstLink=messageLink(first), dupLink=messageLink(dup);
 const phones=[...new Set([...JSON.parse(first.phone_keys||'[]'),...JSON.parse(dup.phone_keys||'[]')])];
 const nicknames=[...new Set([...JSON.parse(first.nickname_keys||'[]'),...JSON.parse(dup.nickname_keys||'[]')])];
 const usernames=[...new Set([...JSON.parse(first.username_keys||'[]'),...JSON.parse(dup.username_keys||'[]')])];
 const whatsapps=[...new Set([...JSON.parse(first.whatsapp_keys||'[]'),...JSON.parse(dup.whatsapp_keys||'[]')])];
 const ages=[...new Set([...JSON.parse(first.age_keys||'[]'),...JSON.parse(dup.age_keys||'[]')])];
 const addresses=[...new Set([...JSON.parse(first.address_keys||'[]'),...JSON.parse(dup.address_keys||'[]')])];
 const body =
`⚠️ <b>DUPLICATE CUSTOMER DETECTED</b> ⚠️

<b>Match Type:</b> ${escapeHtml(types.join(' + '))}

<b>Customer Information:</b>
📞 Phone: <code>${escapeHtml(phones.join(', ')||'Not found')}</code>

<b>First Submission:</b>
👤 ${escapeHtml(first.user_name)}
📅 Submitted: ${fmtDate(first.message_date)}
🏷️ Group: ${escapeHtml(first.chat_title)}
${firstLink ? `🔗 <a href="${firstLink}">View first message</a>` : ''}

<b>Duplicate Submission:</b>
👤 ${escapeHtml(dup.user_name)}
📅 Submitted: ${fmtDate(dup.message_date)}
🏷️ Group: ${escapeHtml(dup.chat_title)}
${dupLink ? `🔗 <a href="${dupLink}">View duplicate message</a>` : ''}

<b>${types.length} Matching Fields</b>

<b>Admin Review Required</b>
No message will be deleted unless an administrator confirms and chooses deletion.`;
 const keyboard=Markup.inlineKeyboard([
  [Markup.button.callback('✅ Confirm Duplicate','review:dup:'+reviewId),Markup.button.callback('❌ Not Duplicate','review:no:'+reviewId)],
  [Markup.button.callback('🗑 Confirm & Delete Duplicate','review:del:'+reviewId)]
 ]);
 // Private admin review cards retain the existing interactive buttons.
 for (const admin of ADMIN_IDS) {
  bot.telegram.sendMessage(admin,body,{parse_mode:'HTML',...keyboard})
   .catch(e=>console.error('Admin notification failed',String(admin),e.message));
 }

 // Public informational alert goes to the group where the duplicate was posted.
 // Review buttons stay private to administrators.
 const destinationGroup = String(dup.chat_id || '');
 if (GROUP_IDS.has(destinationGroup)) {
  const groupBody =
   `⚠️ <b>DUPLICATE CUSTOMER DETECTED</b> ⚠️\\n\\n` +
   `<b>Match Type:</b> ${escapeHtml(types.join(' + '))}\\n` +
   `<b>Customer Information:</b>\\n` +
   `📞 Phone: <code>${escapeHtml(phones.join(', ') || 'Not found')}</code>\\n` +
   `👤 Nickname: ${escapeHtml(nicknames.join(', ') || 'Not found')}\\n` +
   `📱 WhatsApp: <code>${escapeHtml(whatsapps.join(', ') || 'Not found')}</code>\\n\\n` +
   `<b>First Submission:</b>\\n` +
   `👤 ${escapeHtml(first.user_name)}\\n` +
   `📅 ${fmtDate(first.message_date)}\\n` +
   `🏷️ ${escapeHtml(first.chat_title)}\\n` +
   `${firstLink ? `🔗 <a href="${firstLink}">View first message</a>\\n` : ''}` +
   `\\n<b>New Submission:</b>\\n` +
   `👤 ${escapeHtml(dup.user_name)}\\n` +
   `📅 ${fmtDate(dup.message_date)}\\n` +
   `🏷️ ${escapeHtml(dup.chat_title)}\\n` +
   `${dupLink ? `🔗 <a href="${dupLink}">View duplicate message</a>\\n` : ''}` +
   `\\n<b>Admin review required.</b> No message has been deleted.`;
  bot.telegram.sendMessage(destinationGroup,groupBody,{
   parse_mode:'HTML',
   disable_web_page_preview:true
  }).then(()=>console.log('Duplicate group notification sent',destinationGroup,'review',reviewId))
   .catch(e=>console.error('Duplicate group notification failed',destinationGroup,e.message));
 } else {
  console.error('Duplicate group notification skipped: source chat is not in GROUP_IDS',destinationGroup);
 }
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
function saveAndCompare(record) {
 const res=insertMessage.run(record);
 if (!res.changes) return 0;
 const current=db.prepare('SELECT * FROM messages WHERE id=?').get(Number(res.lastInsertRowid));
 // Historical archive is an index only; never emit alerts while importing old messages.
 if (record.source === 'history') return 0;
 let created=0;
 for (const candidate of findCandidates(record)) {
  if (candidate.id===current.id) continue;
  const types=matchTypes(candidate,current);
  if (types.length) { createReview(candidate,current,types); created++; }
 }
 return created;
}

bot.on('message', async (ctx,next)=>{
 const chatId=String(ctx.chat.id);
 if (!GROUP_IDS.has(chatId)) return next();
 const historyCount=db.prepare("SELECT count(*) n FROM messages WHERE source='history'").get().n;
 if (!historyCount) {
  console.error('BLOCKED: no historical records indexed; import the Telegram history ZIP first.');
  await ctx.reply('⚠️ 历史记录尚未同步完成，本条资料暂不进行重复检测。请管理员先导入历史记录 ZIP。').catch(()=>{});
  return next();
 }
 const m=ctx.message, text=m.text || m.caption || '';
 let imageKey='';
 const imageFile = m.photo?.length
  ? m.photo[m.photo.length-1]
  : (m.document?.mime_type?.startsWith('image/') ? m.document : null);
 if (imageFile) {
  try {
   const file=await ctx.telegram.getFileLink(imageFile.file_id);
   const r=await fetch(file.href);
   if(r.ok) imageKey=await imageHash(Buffer.from(await r.arrayBuffer()));
  } catch(e) { console.error('Live image hash failed:',e.message); }
 }
 const from=m.from||{};
 const rec=makeRecord({chatId,chatTitle:ctx.chat.title,messageId:m.message_id,userId:from.id,
  userName:[from.first_name,from.last_name].filter(Boolean).join(' ')||from.username||'Unknown',
  date:m.date,text,imageKey});
 try { saveAndCompare(rec); } catch(e) { console.error('Message indexing error:',e); }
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
    const id=(el.attr('id')||'').replace(/^message-/,'');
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
 if(action==='dup') db.prepare("UPDATE reviews SET status='confirmed_duplicate',reviewed_by=?,reviewed_at=? WHERE id=?").run(String(ctx.from.id),Math.floor(Date.now()/1000),id);
 if(action==='no') db.prepare("UPDATE reviews SET status='not_duplicate',reviewed_by=?,reviewed_at=? WHERE id=?").run(String(ctx.from.id),Math.floor(Date.now()/1000),id);
 if(action==='del') {
  const row=db.prepare('SELECT * FROM messages WHERE id=?').get(review.duplicate_message_id);
  if(!row) return ctx.answerCbQuery('Duplicate message record missing',{show_alert:true});
  if(!row.chat_id || !row.message_id || row.source!=='live' || !/^\d+$/.test(row.message_id))
   return ctx.answerCbQuery('Only live group messages can be deleted; imported history cannot be deleted by the bot.',{show_alert:true});
  try {
   await ctx.telegram.deleteMessage(row.chat_id,Number(row.message_id));
   db.prepare("UPDATE reviews SET status='confirmed_deleted',reviewed_by=?,reviewed_at=? WHERE id=?").run(String(ctx.from.id),Math.floor(Date.now()/1000),id);
  } catch(e) { return ctx.answerCbQuery('Delete failed. Check bot admin permissions.',{show_alert:true}); }
 }
 await ctx.answerCbQuery('Review saved');
 await ctx.editMessageReplyMarkup({inline_keyboard:[]}).catch(()=>{});
 await ctx.reply(action==='no'?'❌ Marked as not duplicate.':action==='del'?'🗑 Duplicate message deleted.':'✅ Duplicate confirmed.');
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
