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
// GROUP_IDS: with one ID, that group is both monitored and the notification destination.
// With multiple IDs, the final ID is the notification destination and preceding IDs are monitored.
const GROUP_ID_LIST = (process.env.GROUP_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
const NOTIFICATION_GROUP_ID = GROUP_ID_LIST.length ? GROUP_ID_LIST[GROUP_ID_LIST.length - 1] : '';
const MONITOR_GROUP_IDS = new Set(GROUP_ID_LIST.length === 1 ? GROUP_ID_LIST : GROUP_ID_LIST.slice(0, -1));
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
const DATA_DIR = process.env.DATA_DIR || '/data';
const DB_PATH = path.join(DATA_DIR, 'finding-duplicate.sqlite');
const TIMEZONE = 'Asia/Yangon';
const PORT = Number(process.env.PORT || 3000);
const IMPORT_SECRET = process.env.IMPORT_SECRET || '';

if (!TOKEN) throw new Error('BOT_TOKEN is required');
if (GROUP_ID_LIST.length < 1) throw new Error('GROUP_IDS must contain at least one Telegram group ID');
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
 image_key TEXT, message_ids TEXT DEFAULT '[]', nickname_keys TEXT DEFAULT '[]', whatsapp_keys TEXT DEFAULT '[]', source TEXT DEFAULT 'live', imported_at INTEGER,
 UNIQUE(chat_id, message_id, source)
);
CREATE INDEX IF NOT EXISTS idx_phone ON messages(phone_keys);
CREATE INDEX IF NOT EXISTS idx_username ON messages(username_keys);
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
try { db.exec("ALTER TABLE messages ADD COLUMN message_ids TEXT DEFAULT '[]'"); }
catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
for (const [column, definition] of [['nickname_keys',"TEXT DEFAULT '[]'"],['whatsapp_keys',"TEXT DEFAULT '[]'"]]) {
 try { db.exec(`ALTER TABLE messages ADD COLUMN ${column} ${definition}`); }
 catch (e) { if (!String(e.message).includes('duplicate column')) throw e; }
}
const bot = new Telegraf(TOKEN);
let BOT_USER_ID = '';

const insertMessage = db.prepare(`INSERT OR IGNORE INTO messages
(chat_id,chat_title,message_id,user_id,user_name,message_date,text,phone_keys,username_keys,text_key,image_key,message_ids,nickname_keys,whatsapp_keys,source,imported_at)
VALUES (@chat_id,@chat_title,@message_id,@user_id,@user_name,@message_date,@text,@phone_keys,@username_keys,@text_key,@image_key,@message_ids,@nickname_keys,@whatsapp_keys,@source,@imported_at)`);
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
 const matches = String(s).match(/(?:\+?\d[\d\s().-]{6,}\d)/g) || [];
 return [...new Set(matches.map(v => v.replace(/\D/g,'')).filter(v => v.length >= 8 && v.length <= 15))].sort();
}

function extractWhatsAppPhones(s='') {
 const text=String(s||'');
 const out=[];
 const labels=/(?:whats\s*app(?:\s*(?:number|no\.?))?|wa\s*(?:number|no\.?)|whatsapp|whatsapp\s*[:：])/ig;
 let m;
 while((m=labels.exec(text))) {
  const tail=text.slice(m.index+m[0].length,Math.min(text.length,m.index+m[0].length+100));
  const nums=tail.match(/(?:\+?\d[\d\s().-]{6,}\d)/g)||[];
  for(const n of nums) { const d=n.replace(/\D/g,''); if(d.length>=8&&d.length<=15) out.push(d); }
 }
 return [...new Set(out)].sort();
}
function extractNicknames(s='') {
 const text=String(s||'');
 const out=[];
 const re=/(?:nickname|nick\s*name|customer'?s?\s*name|client'?s?\s*name|customer\s*nickname|name|昵称|暱稱|客户昵称|客户姓名|姓名)\s*[:：= -]\s*([^\n,，;；|]{2,60})/ig;
 let m;
 while((m=re.exec(text))) {
  const v=m[1].trim().replace(/^[@#]/,'').toLowerCase();
  if(v && !/^not\s*(found|available)$/i.test(v)) out.push(v);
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
function makeRecord({chatId,chatTitle,messageId,messageIds=[],userId,userName,date,text,imageKey='',imageKeys=[],source='live'}) {
 const keys=[...new Set([...(imageKey?[imageKey]:[]),...imageKeys].filter(x=>/^[0-9a-f]{16}$/i.test(x)))];
 return {
  chat_id:String(chatId), chat_title:chatTitle||'', message_id:String(messageId||''),
  message_ids:JSON.stringify(messageIds.length?messageIds:[messageId].filter(Boolean).map(String)),
  user_id:String(userId||''), user_name:userName||'Unknown',
  message_date:Number(date)||Math.floor(Date.now()/1000), text:text||'',
  phone_keys:JSON.stringify(extractPhones(text)), whatsapp_keys:JSON.stringify(extractWhatsAppPhones(text)),
  nickname_keys:JSON.stringify(extractNicknames(text)), username_keys:JSON.stringify(extractUsernames(text)),
  text_key:hashText(text), image_key:JSON.stringify(keys), source, imported_at:Math.floor(Date.now()/1000)
 };
}
function imageHashes(value) {
 try { const parsed=JSON.parse(value||''); if(Array.isArray(parsed)) return parsed.filter(x=>/^[0-9a-f]{16}$/i.test(x)); } catch {}
 return /^[0-9a-f]{16}$/i.test(String(value||'')) ? [String(value)] : [];
}
function imagesMatch(a,b) {
 const aa=imageHashes(a), bb=imageHashes(b);
 return aa.some(x=>bb.some(y=>imageDistance(x,y)<=8));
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
 if (a.text_key && a.text_key===b.text_key) out.push('Text');
 if (imagesMatch(a.image_key,b.image_key)) out.push('Image');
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
 const body =
`⚠️ <b>DUPLICATE CUSTOMER DETECTED</b> ⚠️

<b>Match Type:</b> ${escapeHtml(types.join(' + '))}

<b>Customer Information:</b>
📞 Phone: <code>${escapeHtml(phones.join(', ')||'Not found')}</code>
🟢 WhatsApp: <code>${escapeHtml([...new Set([...JSON.parse(first.whatsapp_keys||'[]'),...JSON.parse(dup.whatsapp_keys||'[]')])].join(', ')||'Not found')}</code>
👤 Nickname: <code>${escapeHtml(nicknames.join(', ')||'Not found')}</code>
🔗 Username: <code>${escapeHtml(usernames.join(', ')||'Not found')}</code>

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
Only authorized admins can review this alert.`;
 const keyboard=Markup.inlineKeyboard([
  [Markup.button.callback('✅ Confirm Duplicate','review:dup:'+reviewId),Markup.button.callback('❌ Not Duplicate','review:no:'+reviewId)],
  [Markup.button.callback('🗑 Confirm & Delete Duplicate','review:del:'+reviewId)]
 ]);
 // The fixed group sees the alert without buttons; only admin private chats receive review controls.
 bot.telegram.sendMessage(NOTIFICATION_GROUP_ID,body,{parse_mode:'HTML',disable_web_page_preview:true})
  .catch(e=>console.error('Notification group send failed:',e.message));
 for (const admin of ADMIN_IDS) bot.telegram.sendMessage(admin,body,{parse_mode:'HTML',disable_web_page_preview:true,...keyboard})
  .catch(e=>console.error('Admin private notification failed:',e.message));
}
function findCandidates(record) {
 const clauses=[], args=[];
 for(const v of JSON.parse(record.phone_keys||'[]')) { clauses.push('phone_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 for(const v of JSON.parse(record.username_keys||'[]')) { clauses.push('username_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 for(const v of JSON.parse(record.nickname_keys||'[]')) { clauses.push('nickname_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 for(const v of JSON.parse(record.whatsapp_keys||'[]')) { clauses.push('whatsapp_keys LIKE ?'); args.push('%'+JSON.stringify(v).slice(1,-1)+'%'); }
 if(record.text_key) { clauses.push('text_key=?'); args.push(record.text_key); }
 const adminPlaceholders=[...ADMIN_IDS].map(()=>'?').join(',');
 const eligibility = ADMIN_IDS.size
  ? ` AND (user_id IS NULL OR user_id='' OR user_id NOT IN (${adminPlaceholders}))`
  : '';
 let candidates=clauses.length
  ? db.prepare('SELECT * FROM messages WHERE ('+clauses.join(' OR ')+')'+eligibility+' LIMIT 500').all(...args,...ADMIN_IDS)
  : [];
 // A perceptual hash can differ in any bit position, so prefix-bucketing can miss valid matches.
 // Scan stored image hashes separately; the expected historical index is modest enough for this.
 if(imageHashes(record.image_key).length) {
  const imageRows=db.prepare("SELECT * FROM messages WHERE image_key<>''"+eligibility).all(...ADMIN_IDS);
  const seen=new Set(candidates.map(r=>r.id));
  for(const row of imageRows) if(!seen.has(row.id) && imagesMatch(row.image_key,record.image_key)) candidates.push(row);
 }
 return candidates.filter(r => {
  if (ADMIN_IDS.has(String(r.user_id||''))) return false;
  return overlapJson(r.phone_keys,record.phone_keys) ||
   overlapJson(r.whatsapp_keys,record.whatsapp_keys) ||
   overlapJson(r.nickname_keys,record.nickname_keys) ||
   overlapJson(r.username_keys,record.username_keys) ||
   (record.text_key && r.text_key===record.text_key) ||
   imagesMatch(r.image_key,record.image_key);
 });
}
function saveAndCompare(record) {
 if (ADMIN_IDS.has(String(record.user_id||''))) return 0;
 const res=insertMessage.run(record);
 if (!res.changes) return 0;
 const current=db.prepare('SELECT * FROM messages WHERE id=?').get(Number(res.lastInsertRowid));
 // History is indexed silently: no retroactive alerts or review cards during import.
 if (record.source !== 'live') return 0;
 const candidates=findCandidates(current).filter(candidate=>candidate.id!==current.id);
 if (!candidates.length) return 0;
 // Consolidate every match into one alert for this incoming employee submission.
 candidates.sort((a,b)=>(a.message_date||0)-(b.message_date||0));
 const best=candidates[0];
 const allTypes=[...new Set(candidates.flatMap(candidate=>matchTypes(candidate,current)))];
 if (allTypes.length) { createReview(best,current,allTypes); return 1; }
 return 0;
}

const albumQueues = new Map();
async function hashTelegramPhoto(photo) {
 try {
  const file=await bot.telegram.getFileLink(photo.file_id);
  const response=await fetch(file.href);
  if(response.ok) return await imageHash(Buffer.from(await response.arrayBuffer()));
 } catch(e) { console.error('Live image hash failed:',e.message); }
 return '';
}
async function processSubmission(chat, messages) {
 const eligible=messages.filter(m=>{
  const from=m.from||{};
  return !from.is_bot && !ADMIN_IDS.has(String(from.id||'')) && !m.sender_chat;
 });
 if(!eligible.length) return;
 const sender=eligible[0].from||{};
 const sameSender=eligible.filter(m=>String((m.from||{}).id||'')===String(sender.id||''));
 if(!sameSender.length) return;
 const text=sameSender.map(m=>m.text||m.caption||'').filter(Boolean).join('\n');
 const photos=sameSender.flatMap(m=>m.photo?.length?[m.photo[m.photo.length-1]]:[]);
 const imageKeys=(await Promise.all(photos.map(hashTelegramPhoto))).filter(Boolean);
 const ids=sameSender.map(m=>String(m.message_id));
 const first=sameSender[0];
 const rec=makeRecord({chatId:chat.id,chatTitle:chat.title,messageId:ids[0],messageIds:ids,
  userId:sender.id,userName:[sender.first_name,sender.last_name].filter(Boolean).join(' ')||sender.username||'Unknown',
  date:first.date,text,imageKeys});
 try { saveAndCompare(rec); } catch(e) { console.error('Message indexing error:',e); }
}
bot.on('message', async (ctx,next)=>{
 const chatId=String(ctx.chat.id);
 if (!MONITOR_GROUP_IDS.has(chatId)) return next();
 const m=ctx.message || {}, from=m.from||{};
 if (from.is_bot || ADMIN_IDS.has(String(from.id||'')) || m.sender_chat) return next();
 if (m.media_group_id) {
  const key=chatId+':'+String(m.media_group_id);
  let queue=albumQueues.get(key);
  if(!queue) queue={chat:ctx.chat,messages:[],timer:null};
  queue.messages.push(m);
  if(queue.timer) clearTimeout(queue.timer);
  queue.timer=setTimeout(()=>{
   albumQueues.delete(key);
   processSubmission(queue.chat,queue.messages).catch(e=>console.error('Album processing failed:',e));
  },1800);
  albumQueues.set(key,queue);
 } else {
  await processSubmission(ctx.chat,[m]);
 }
 return next();
});


function reconcileLiveAgainstHistory() {
 let created=0;
 const liveRows=db.prepare("SELECT * FROM messages WHERE source='live' ORDER BY message_date ASC").all();
 for(const live of liveRows) {
  if(ADMIN_IDS.has(String(live.user_id||''))) continue;
  const matches=findCandidates(live).filter(r=>r.id!==live.id && r.source==='history');
  if(!matches.length) continue;
  matches.sort((a,b)=>(a.message_date||0)-(b.message_date||0));
  const types=[...new Set(matches.flatMap(r=>matchTypes(r,live)))];
  if(types.length) { createReview(matches[0],live,types); created++; }
 }
 return created;
}

// Telegram Desktop JSON export parser. JSON is required for reliable sender-ID filtering.
function jsonMessageText(value) {
 if (typeof value === 'string') return value;
 if (Array.isArray(value)) return value.map(v => typeof v === 'string' ? v : (v && typeof v.text === 'string' ? v.text : '')).join('');
 return '';
}
function extractUserId(value) {
 if (value && typeof value === 'object') {
  value = value.user_id ?? value.userId ?? value.id ?? value.peer_id ?? '';
 }
 const raw=String(value||'').trim();
 const m=raw.match(/^(?:user)?(\d+)$/i);
 return m ? m[1] : '';
}

async function importHtmlExport(zipPath, filename) {
 const work=path.join(IMPORT_DIR,'html-work-'+Date.now());
 fs.mkdirSync(work,{recursive:true});
 try {
  await fs.createReadStream(zipPath).pipe(unzipper.Extract({path:work})).promise();
  const htmlFiles=[];
  const walk=d=>{ for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name); if(e.isDirectory())walk(p); else if(/\.html$/i.test(e.name) && /^messages(?:\d+)?\.html$/i.test(path.basename(e.name))) htmlFiles.push(p);} };
  walk(work);
  if(!htmlFiles.length) throw new Error('No Telegram Desktop messages.html files found in ZIP.');
  db.transaction(()=>{
   db.exec(`DELETE FROM reviews WHERE first_message_id IN (SELECT id FROM messages WHERE source='history')
     OR duplicate_message_id IN (SELECT id FROM messages WHERE source='history')`);
   db.prepare("DELETE FROM messages WHERE source='history'").run();
  })();
  let imported=0, skipped=0, adminSkipped=0, filesProcessed=0, mediaHashed=0;
  const imageCache=new Map();
  for(const file of htmlFiles.sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}))) {
   const html=fs.readFileSync(file,'utf8');
   const $=cheerio.load(html);
   const chatTitle=$('.page_header .text').first().text().trim() || $('.page_header').first().text().trim() || 'Telegram HTML export';
   let lastSender='Unknown';
   for (const el of $('.message.default').toArray()) {
    const node=$(el);
    const id=String(node.attr('id')||'').replace(/^message-?/,'');
    const sender=node.find('.from_name').first().text().trim();
    if(sender) lastSender=sender;
    const dateTitle=node.find('.date.details').attr('title') || node.find('.pull_right.date').attr('title') || '';
    const ts=Date.parse(dateTitle.replace(' UTC','Z'))/1000 || 0;
    const text=node.find('.text').map((i,e)=>$(e).text()).get().join('\n').trim();
    const photoLinks=node.find('a.photo_wrap').map((i,e)=>$(e).attr('href')).get();
    const fileLinks=node.find('a.media_wrap, a.file_wrap').map((i,e)=>$(e).attr('href')).get();
    const mediaLinks=[...photoLinks,...fileLinks];
    const keys=[];
    for(const relative of mediaLinks) {
     const clean=String(relative||'').split(/[?#]/)[0].replace(/\\/g,'/');
     if(!clean || path.isAbsolute(clean) || clean.split('/').includes('..')) continue;
     const abs=path.resolve(path.dirname(file),clean);
     if(!abs.startsWith(path.resolve(work)+path.sep) || !fs.existsSync(abs)) continue;
     if(!imageCache.has(abs)) {
      try { imageCache.set(abs,await imageHash(fs.readFileSync(abs))); mediaHashed++; }
      catch { imageCache.set(abs,''); }
     }
     if(imageCache.get(abs)) keys.push(imageCache.get(abs));
    }
    if(!text && !keys.length) { skipped++; continue; }
    // Telegram HTML exports generally omit numeric sender IDs. Keep these rows searchable.
    // When an export does contain a tg://user?id=... link, use it to exclude known admins.
    const senderHref=node.find('.from_name a[href*="user?id="]').attr('href') || '';
    const idMatch=senderHref.match(/user\?id=(\d+)/i);
    const userId=idMatch ? idMatch[1] : '';
    if(userId && (ADMIN_IDS.has(userId) || userId===BOT_USER_ID)) { adminSkipped++; continue; }
    const rec=makeRecord({chatId:[...MONITOR_GROUP_IDS][0]||'html-export',chatTitle,
      messageId:id||`${path.basename(file)}-${imported}`,userId,userName:lastSender,
      date:ts||Math.floor(Date.now()/1000),text,imageKeys:keys,source:'history'});
    insertMessage.run(rec);
    imported++;
   }
   filesProcessed++;
  }
  const historyMatches=reconcileLiveAgainstHistory();
  db.prepare('INSERT INTO imports(chat_id,filename,imported_count,duplicate_count,imported_at) VALUES (?,?,?,?,?)')
   .run('html-export',filename,imported,historyMatches,Math.floor(Date.now()/1000));
  return {imported,duplicateCount:historyMatches,historyMatches,skipped,adminSkipped,missingSenderId:imported,pages:filesProcessed,mediaHashed,format:'HTML'};
 } finally { fs.rmSync(work,{recursive:true,force:true}); }
}

async function importJsonExport(zipPath, filename) {
 const work=path.join(IMPORT_DIR,'work-'+Date.now());
 fs.mkdirSync(work,{recursive:true});
 try {
  await fs.createReadStream(zipPath).pipe(unzipper.Extract({path:work})).promise();
  const jsonFiles=[];
  const walk=d=>{ for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name); if(e.isDirectory())walk(p); else if(/\.json$/i.test(e.name))jsonFiles.push(p);} };
  walk(work);
  const exports=[];
  for(const file of jsonFiles) {
   let obj; try { obj=JSON.parse(fs.readFileSync(file,'utf8')); } catch { continue; }
   if(obj && Array.isArray(obj.messages)) exports.push({file,obj});
  }
  if(!exports.length) throw new Error('No Telegram Desktop JSON export found. Please export using JSON format, not HTML.');
  // Replace old imported history only; preserve live employee submissions.
  db.transaction(()=>{
   db.exec(`DELETE FROM reviews WHERE first_message_id IN (SELECT id FROM messages WHERE source='history')
     OR duplicate_message_id IN (SELECT id FROM messages WHERE source='history')`);
   db.prepare("DELETE FROM messages WHERE source='history'").run();
  })();
  let imported=0, duplicateCount=0, skipped=0, mediaHashed=0, filesProcessed=0, adminSkipped=0, missingSenderId=0;
  const imageCache=new Map();
  const safeMediaPath=(relative)=>{
   const clean=String(relative||'').split(/[?#]/)[0].replace(/\\/g,'/');
   if(!clean || path.isAbsolute(clean) || clean.split('/').includes('..')) return null;
   const p=path.resolve(work,clean);
   return p.startsWith(path.resolve(work)+path.sep) && fs.existsSync(p) ? p : null;
  };
  for(const {file,obj} of exports) {
   const title=String(obj.name||obj.title||'Telegram export');
   const chatId=String(obj.id||obj.chat_id||('json:'+title));
   for(const m of obj.messages) {
    if(!m || m.type!=='message') { skipped++; continue; }
    const userId=extractUserId(m.from_id ?? m.fromId ?? m.from_user_id ?? m.sender_id ?? '');
    if(userId && (ADMIN_IDS.has(userId) || userId===BOT_USER_ID)) { adminSkipped++; skipped++; continue; }
    if(!userId) missingSenderId++;
    const text=jsonMessageText(m.text);
    let imageKey='';
    const media=String(m.photo||m.file||'');
    if(media && /\.(jpe?g|png|webp|gif)$/i.test(media)) {
     const abs=safeMediaPath(media);
     if(abs) {
      if(!imageCache.has(abs)) {
       try { imageCache.set(abs,await imageHash(fs.readFileSync(abs))); mediaHashed++; }
       catch { imageCache.set(abs,''); }
      }
      imageKey=imageCache.get(abs)||'';
     }
    }
    if(!text && !imageKey) { skipped++; continue; }
    const ts=Number(m.date_unixtime)||Math.floor(Date.parse(m.date||'')/1000)||0;
    const rec=makeRecord({chatId,chatTitle:title,messageId:m.id,userId,
      userName:String(m.from||'Unknown'),date:ts,text,imageKey,source:'history'});
    duplicateCount+=saveAndCompare(rec); imported++;
   }
   filesProcessed++;
  }
  // After history sync, re-check every existing live employee submission against the full history.
  // This is the missing step that makes old records detectable even if they were submitted before import.
  let historyMatches=0;
  const liveRows=db.prepare("SELECT * FROM messages WHERE source='live' AND (user_id IS NULL OR user_id='' OR user_id NOT IN ("+
    [...ADMIN_IDS].map(()=>'?').join(',')+")) ORDER BY message_date ASC").all(...ADMIN_IDS);
  for (const live of liveRows) {
   const matches=findCandidates(live).filter(r=>r.id!==live.id && r.source==='history');
   if (!matches.length) continue;
   matches.sort((a,b)=>(a.message_date||0)-(b.message_date||0));
   const types=[...new Set(matches.flatMap(r=>matchTypes(r,live)))];
   if(types.length) { createReview(matches[0],live,types); historyMatches++; }
  }
  db.prepare('INSERT INTO imports(chat_id,filename,imported_count,duplicate_count,imported_at) VALUES (?,?,?,?,?)')
   .run('history-export',filename,imported,duplicateCount+historyMatches,Math.floor(Date.now()/1000));
  return {format:'History',imported,duplicateCount:duplicateCount+historyMatches,historyMatches,pages:filesProcessed,mediaHashed,skipped,adminSkipped,missingSenderId};
 } finally { fs.rmSync(work,{recursive:true,force:true}); }
}

// Upload page: large files bypass Telegram Bot API's file-download size limit.
const app=express();
const upload=multer({dest:IMPORT_DIR,limits:{fileSize:1024*1024*1024}});
app.get('/',(req,res)=>res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Finding Duplicate Import</title>
<style>body{font:16px Arial;max-width:620px;margin:50px auto;padding:20px;background:#111;color:#eee}input,button{padding:12px;margin:10px 0;width:100%;box-sizing:border-box}button{background:#d5ad55;border:0;font-weight:bold;cursor:pointer}</style>
<h2>X-WALLET Finding Duplicate Bot</h2><p>Upload a Telegram Desktop export ZIP (JSON or HTML, up to 1 GB). Historical messages are indexed silently; only new employee submissions generate alerts. JSON is required to reliably exclude admins by numeric Telegram ID.</p>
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
   let result;
   try { result=await importJsonExport(req.file.path,req.file.originalname); }
   catch(e) {
    if (/No Telegram Desktop JSON export found|Unexpected token|JSON/.test(String(e.message))) {
     result=await importHtmlExport(req.file.path,req.file.originalname);
    } else throw e;
   }
   console.log('History import completed:',result);
   for(const admin of ADMIN_IDS) bot.telegram.sendMessage(admin,
    `✅ ${result.format||'JSON'} history import completed\n\nPages: ${result.pages}\nMessages indexed: ${result.imported}\nImage files hashed: ${result.mediaHashed}\nAdmin messages skipped: ${result.adminSkipped}\nMessages without sender ID skipped: ${result.missingSenderId}\nDuplicate matches generated: ${result.duplicateCount}\nEmpty messages skipped: ${result.skipped}`).catch(()=>{});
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
   const ids=(()=>{try{return JSON.parse(row.message_ids||'[]')}catch{return [row.message_id]}})();
   for (const messageId of ids) await ctx.telegram.deleteMessage(row.chat_id,Number(messageId));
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
 const adminList=[...ADMIN_IDS];
 const adminFilter=adminList.length ? ` AND user_id NOT IN (${adminList.map(()=>'?').join(',')})` : '';
 const n=db.prepare(`SELECT count(*) n FROM messages WHERE (user_id IS NULL OR user_id='' OR user_id NOT IN (${adminList.map(()=>'?').join(',')}))`).get(...adminList).n;
 const r=db.prepare("SELECT count(*) n FROM reviews WHERE status='pending'").get().n;
 return ctx.reply(`📊 Indexed messages: ${n}\n⏳ Pending reviews: ${r}`);
});
function cleanupExcludedRecords() {
 const excludedIds=[...ADMIN_IDS];
 const idClause=excludedIds.length ? `user_id IN (${excludedIds.map(()=>'?').join(',')})` : '0';
 // Remove stale review cards caused by old admin/bot/ID-less HTML rows.
 db.prepare(`DELETE FROM reviews WHERE
  first_message_id IN (SELECT id FROM messages WHERE (${idClause}))
  OR duplicate_message_id IN (SELECT id FROM messages WHERE (${idClause}))`)
  .run(...excludedIds,...excludedIds);
 // Remove live rows authored by configured admins; keep all live employee submissions.
 db.prepare(`DELETE FROM messages WHERE source='live' AND ((${idClause}) OR user_id=?)`)
  .run(...excludedIds,BOT_USER_ID);
}
bot.telegram.getMe().then(me=>{
 BOT_USER_ID=String(me.id);
 cleanupExcludedRecords();
 return bot.launch();
}).then(()=>console.log('Finding Duplicate Bot started; monitored groups:',[...MONITOR_GROUP_IDS],'notification group:',NOTIFICATION_GROUP_ID)).catch(console.error);
process.once('SIGINT',()=>bot.stop('SIGINT'));
process.once('SIGTERM',()=>bot.stop('SIGTERM'));
