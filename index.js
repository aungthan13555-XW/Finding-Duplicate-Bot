const { Telegraf, Markup } = require('telegraf');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const AdmZip = require('adm-zip');
const Database = require('better-sqlite3');

const TOKEN = process.env.BOT_TOKEN;
const GROUP_IDS = new Set((process.env.GROUP_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
const ADMIN_IDS = new Set((process.env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
const DATA_DIR = process.env.DATA_DIR || '/data';
const DB_PATH = path.join(DATA_DIR, 'finding-duplicate.sqlite');
const TIMEZONE = 'Asia/Yangon';

if (!TOKEN) throw new Error('BOT_TOKEN is required');
if (!GROUP_IDS.size) throw new Error('GROUP_IDS is required (comma-separated chat IDs)');
if (!ADMIN_IDS.size) throw new Error('ADMIN_IDS is required (comma-separated Telegram user IDs)');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS messages (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 chat_id TEXT NOT NULL, chat_title TEXT, message_id TEXT, user_id TEXT, user_name TEXT,
 message_date INTEGER, text TEXT, phone_keys TEXT, username_keys TEXT, text_key TEXT,
 image_key TEXT, source TEXT DEFAULT 'live', imported_at INTEGER,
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

const bot = new Telegraf(TOKEN);
const insertMessage = db.prepare(`INSERT OR IGNORE INTO messages
(chat_id,chat_title,message_id,user_id,user_name,message_date,text,phone_keys,username_keys,text_key,image_key,source,imported_at)
VALUES (@chat_id,@chat_title,@message_id,@user_id,@user_name,@message_date,@text,@phone_keys,@username_keys,@text_key,@image_key,@source,@imported_at)`);
const findCandidates = db.prepare(`SELECT * FROM messages WHERE
(phone_keys <> '[]' AND phone_keys = @phone_keys) OR
(username_keys <> '[]' AND username_keys = @username_keys) OR
(text_key <> '' AND text_key = @text_key) OR
(image_key <> '' AND image_key = @image_key)
ORDER BY message_date ASC LIMIT 20`);
const insertReview = db.prepare(`INSERT OR IGNORE INTO reviews
(first_message_id,duplicate_message_id,match_types,created_at) VALUES (?,?,?,?)`);

function escapeHtml(s='') {
 return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function normalizeText(s='') { return String(s).normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+/g,' ').replace(/[^\p{L}\p{N}@+]/gu,' ').replace(/\s+/g,' ').trim(); }
function extractPhones(s='') {
 const matches = String(s).match(/(?:\+?\d[\d\s().-]{6,}\d)/g) || [];
 return [...new Set(matches.map(v => v.replace(/\D/g,'')).filter(v => v.length >= 8 && v.length <= 15))].sort();
}
function extractUsernames(s='') {
 const found = String(s).match(/@[A-Za-z0-9_]{4,32}/g) || [];
 return [...new Set(found.map(v => v.slice(1).toLowerCase()))].sort();
}
function hashText(s='') { const n=normalizeText(s); return n.length >= 30 ? crypto.createHash('sha256').update(n).digest('hex') : ''; }
function makeRecord({chatId,chatTitle,messageId,userId,userName,date,text,imageKey='',source='live'}) {
 return {
  chat_id:String(chatId), chat_title:chatTitle||'', message_id:String(messageId||''), user_id:String(userId||''),
  user_name:userName||'Unknown', message_date:Number(date)||Math.floor(Date.now()/1000), text:text||'',
  phone_keys:JSON.stringify(extractPhones(text)), username_keys:JSON.stringify(extractUsernames(text)),
  text_key:hashText(text), image_key:imageKey, source, imported_at:Math.floor(Date.now()/1000)
 };
}
function matchTypes(a,b) {
 const out=[];
 if (a.phone_keys!=='[]' && a.phone_keys===b.phone_keys) out.push('Phone');
 if (a.username_keys!=='[]' && a.username_keys===b.username_keys) out.push('Username');
 if (a.text_key && a.text_key===b.text_key) out.push('Text');
 if (a.image_key && a.image_key===b.image_key) out.push('Image');
 return out;
}
function messageLink(row) {
 const id=String(row.chat_id);
 if (id.startsWith('-100')) return `https://t.me/c/${id.slice(4)}/${row.message_id}`;
 return '';
}
function fmtDate(ts) {
 return new Intl.DateTimeFormat('en-CA',{timeZone:TIMEZONE,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(ts*1000));
}
function createReview(first, dup, types) {
 const result=insertReview.run(first.id,dup.id,types.join(' + '),Math.floor(Date.now()/1000));
 if (!result.changes) return;
 const reviewId=Number(result.lastInsertRowid);
 const firstLink=messageLink(first), dupLink=messageLink(dup);
 const body =
`⚠️ <b>DUPLICATE CUSTOMER DETECTED</b> ⚠️

<b>Match Type:</b> ${escapeHtml(types.join(' + '))}

<b>Customer Information:</b>
${first.phone_keys!=='[]' ? `📞 Phone: <code>${escapeHtml(JSON.parse(first.phone_keys).join(', '))}</code>` : '📞 Phone: Not found'}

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
 for (const admin of ADMIN_IDS) bot.telegram.sendMessage(admin,body,{parse_mode:'HTML',...keyboard}).catch(e=>console.error('Admin notification failed',e.message));
}
function saveAndCompare(record) {
 const res=insertMessage.run(record);
 if (!res.changes) return;
 const current=db.prepare('SELECT * FROM messages WHERE id=?').get(Number(res.lastInsertRowid));
 const candidates=findCandidates.all(record);
 for (const candidate of candidates) {
  if (candidate.id===current.id) continue;
  const types=matchTypes(candidate,current);
  if (types.length) createReview(candidate,current,types);
 }
}

bot.on('message', async (ctx,next)=>{
 const chatId=String(ctx.chat.id);
 if (!GROUP_IDS.has(chatId)) return next();
 const m=ctx.message;
 const text=m.text || m.caption || '';
 let imageKey='';
 if (m.photo && m.photo.length) {
  // Telegram file_unique_id detects the same Telegram media object, not visually similar re-uploads.
  imageKey=m.photo[m.photo.length-1].file_unique_id || '';
 }
 const from=m.from||{};
 const rec=makeRecord({chatId,chatTitle:ctx.chat.title,messageId:m.message_id,userId:from.id,userName:[from.first_name,from.last_name].filter(Boolean).join(' ')||from.username||'Unknown',date:m.date,text,imageKey});
 try { saveAndCompare(rec); } catch(e) { console.error('Message indexing error:',e); }
 return next();
});

function flattenExport(json, fallbackTitle='Imported Telegram Chat') {
 const out=[];
 const chats = json.chats?.list || (Array.isArray(json.chats) ? json.chats : null);
 const sources = chats || [json];
 for (const chat of sources) {
  const messages=chat.messages || [];
  for (const m of messages) {
   if (m.type && m.type!=='message') continue;
   let text='';
   if (typeof m.text==='string') text=m.text;
   else if (Array.isArray(m.text)) text=m.text.map(x=>typeof x==='string'?x:(x.text||'')).join('');
   out.push({
    chatId:chat.id || json.id || chat.name || fallbackTitle,
    chatTitle:chat.name || json.name || fallbackTitle,
    messageId:m.id, userId:String(m.from_id||'').replace(/^user/,''),
    userName:m.from||'Unknown',
    date:m.date_unixtime ? Number(m.date_unixtime) : Math.floor(new Date(m.date||Date.now()).getTime()/1000),
    text, mediaName:typeof m.photo==='string'?m.photo:(typeof m.file==='string'?m.file:'')
   });
  }
 }
 return out;
}
function collectJsonFiles(dir) {
 let files=[];
 for (const ent of fs.readdirSync(dir,{withFileTypes:true})) {
  const p=path.join(dir,ent.name);
  if(ent.isDirectory()) files=files.concat(collectJsonFiles(p));
  else if(ent.isFile() && ent.name.toLowerCase().endsWith('.json')) files.push(p);
 }
 return files;
}
bot.on('document', async ctx=>{
 if (ctx.chat.type!=='private' || !ADMIN_IDS.has(String(ctx.from.id))) return;
 const doc=ctx.message.document;
 if (!doc.file_name?.toLowerCase().endsWith('.zip')) return ctx.reply('Please upload a Telegram Desktop export ZIP file.');
 await ctx.reply('📦 ZIP received. Importing JSON message history. This may take a while for large exports.');
 const temp=path.join(DATA_DIR,`import-${Date.now()}`);
 fs.mkdirSync(temp,{recursive:true});
 try {
  const link=await ctx.telegram.getFileLink(doc.file_id);
  const response=await fetch(link.href);
  if(!response.ok) throw new Error('Telegram download failed');
  const buffer=Buffer.from(await response.arrayBuffer());
  const zipPath=path.join(temp,'export.zip');
  fs.writeFileSync(zipPath,buffer);
  const zip=new AdmZip(zipPath);
  zip.extractAllTo(path.join(temp,'unzipped'),true);
  const jsonFiles=collectJsonFiles(path.join(temp,'unzipped'));
  let imported=0, duplicates=0;
  for(const jf of jsonFiles) {
   let parsed;
   try { parsed=JSON.parse(fs.readFileSync(jf,'utf8')); } catch { continue; }
   const rows=flattenExport(parsed, path.basename(jf, '.json'));
   for(const row of rows) {
    const text=row.text || '';
    const rec=makeRecord({chatId:row.chatId,chatTitle:row.chatTitle,messageId:row.messageId,userId:row.userId,userName:row.userName,date:row.date,text,imageKey:'' ,source:'history'});
    const before=db.prepare('SELECT id FROM messages WHERE chat_id=? AND message_id=? AND source=?').get(rec.chat_id,rec.message_id,'history');
    if(before) continue;
    const beforeCount=db.prepare('SELECT count(*) n FROM reviews').get().n;
    saveAndCompare(rec); imported++;
    if(db.prepare('SELECT count(*) n FROM reviews').get().n>beforeCount) duplicates++;
   }
  }
  db.prepare('INSERT INTO imports(chat_id,filename,imported_count,duplicate_count,imported_at) VALUES (?,?,?,?,?)')
    .run('',doc.file_name,imported,duplicates,Math.floor(Date.now()/1000));
  await ctx.reply(`✅ Import completed\n\n📥 Imported messages: ${imported}\n⚠️ Duplicate matches created: ${duplicates}\n\nNote: JSON text and metadata were indexed. Media similarity analysis requires media-file processing; this import build does not yet compare image pixels.`);
 } catch(e) {
  console.error('History import failed:',e);
  await ctx.reply('❌ Import failed: '+e.message);
 } finally {
  fs.rmSync(temp,{recursive:true,force:true});
 }
});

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
  if(!row.chat_id || !row.message_id || row.source!=='live') {
   return ctx.answerCbQuery('Only live group messages can be deleted; imported history cannot be deleted by the bot.',{show_alert:true});
  }
  try {
   await ctx.telegram.deleteMessage(row.chat_id,Number(row.message_id));
   db.prepare("UPDATE reviews SET status='confirmed_deleted',reviewed_by=?,reviewed_at=? WHERE id=?").run(String(ctx.from.id),Math.floor(Date.now()/1000),id);
  } catch(e) { return ctx.answerCbQuery('Delete failed. Check bot admin permissions.',{show_alert:true}); }
 }
 await ctx.answerCbQuery('Review saved');
 await ctx.editMessageReplyMarkup({inline_keyboard:[]}).catch(()=>{});
 await ctx.reply(action==='no'?'❌ Marked as not duplicate.':action==='del'?'🗑 Duplicate message deleted.':'✅ Duplicate confirmed.');
});

bot.command('start',ctx=>ctx.reply('Finding Duplicate Bot is online.\n\nAdmin: upload a Telegram Desktop export ZIP here to import history.\nConfigured groups: '+GROUP_IDS.size));
bot.command('status',ctx=>{
 if(ctx.chat.type!=='private'||!ADMIN_IDS.has(String(ctx.from.id))) return;
 const n=db.prepare('SELECT count(*) n FROM messages').get().n;
 const r=db.prepare("SELECT count(*) n FROM reviews WHERE status='pending'").get().n;
 return ctx.reply(`📊 Indexed messages: ${n}\n⏳ Pending reviews: ${r}`);
});
bot.launch().then(()=>console.log('Finding Duplicate Bot started; groups:',[...GROUP_IDS])).catch(console.error);
process.once('SIGINT',()=>bot.stop('SIGINT'));
process.once('SIGTERM',()=>bot.stop('SIGTERM'));
