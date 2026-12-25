// ─────────────────────────────────────────────────────────────
//  Watan First Digital — Leave Request System (v1)
// ─────────────────────────────────────────────────────────────

try { require('dotenv').config(); } catch(e) {}

const express       = require('express');
const rateLimit     = require('express-rate-limit');
const crypto        = require('crypto');
const session       = require('express-session');
const bcrypt        = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const initSqlJs     = require('sql.js');

const { createClient } = require('@supabase/supabase-js');

// ── CONFIG ─────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const SESSION_SECRET = 'wfd_leave_s3cr3t_2026_x7m9k2';
const BREVO_API_KEY = process.env.BREVO_API_KEY || '';
const BREVO_SENDER = { name: 'Watan First Digital', email: 'abdulrahmanbadawy692@gmail.com' };
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';

let db; // sql.js database instance
let supabase;
try { if (SUPABASE_URL && SUPABASE_KEY) supabase = createClient(SUPABASE_URL, SUPABASE_KEY); } catch(e) { supabase = null; }

// ── SUPABASE HELPERS (write-through cache) ─────────────────
async function cloudInsert(table, data) {
  if (!supabase) return;
  try { await supabase.from(table).upsert(data); } catch(e) { console.error('[CLOUD] Insert error:', table, e.message); }
}
async function cloudUpdate(table, id, data) {
  if (!supabase) return;
  try { await supabase.from(table).update(data).eq('id', id); } catch(e) { console.error('[CLOUD] Update error:', table, e.message); }
}

// ── HELPERS ────────────────────────────────────────────────
function escapeHtml(s) { return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }

function dbAll(sql, params) {
  const stmt = db.prepare(sql);
  if (params) stmt.bind(params);
  const rows = [];
  while (stmt.step()) rows.push(stmt.getAsObject());
  stmt.free();
  return rows;
}

function dbGet(sql, params) {
  const rows = dbAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function dbRun(sql, params) {
  if (params) db.run(sql, params);
  else db.run(sql);
}

async function sendBrevoEmail(to, subject, html) {
  if (!BREVO_API_KEY) { console.log('[EMAIL] No API key, skipping:', to); return false; }
  try {
    const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': BREVO_API_KEY },
      body: JSON.stringify({ sender: BREVO_SENDER, to: [{ email: to }], subject, htmlContent: html })
    });
    const data = await resp.json();
    if (resp.ok) { console.log('[OK] Email sent to', to); return true; }
    else { console.error('[ERROR] Brevo:', JSON.stringify(data)); return false; }
  } catch(e) { console.error('[ERROR] Email:', e.message); return false; }
}

// Auto-restore session from remember token cookie
function autoLogin(req, res, next) {
  if (req.session && (req.session.user || req.session.admin)) return next();
  const token = req.headers.cookie && req.headers.cookie.match(/wfd_remember=([^;]+)/);
  if (token) {
    const user = dbGet('SELECT * FROM users WHERE remember_token=?', [token[1]]);
    if (user) {
      if (user.is_admin) { req.session.admin = { id: user.id, name: user.full_name, email: user.email }; }
      else { req.session.user = { id: user.id, name: user.full_name, email: user.email, department: user.department }; }
      console.log('[AUTH] Auto-login:', user.email);
    }
  }
  next();
}

function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({success:false,message:'Please log in.'});
  res.redirect('/');
}
function requireAdmin(req, res, next) {
  if (req.session && req.session.admin) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({success:false,message:'Admin access required.'});
  res.redirect('/admin/login');
}

function setRememberCookie(res, token) {
  res.setHeader('Set-Cookie', 'wfd_remember=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + (30*24*60*60) + (process.env.NODE_ENV==='production'?'; Secure':''));
}
function clearRememberCookie(res) {
  res.setHeader('Set-Cookie', 'wfd_remember=; Path=/; HttpOnly; Max-Age=0');
}

function addNotification(userId, message) {
  const id = uuidv4();
  const createdAt = new Date().toISOString();
  dbRun('INSERT INTO notifications (id,user_id,message,created_at) VALUES (?,?,?,?)', [id, userId, message, createdAt]);
  cloudInsert('lv_notifications', {id, user_id:userId, message, is_read:0, created_at:createdAt});
}

const authLimiter = rateLimit({ windowMs: 15*60*1000, max: 20, message: { success:false, message:'Too many attempts.' } });

// ── SHARED HTML HELPERS ────────────────────────────────────
function langToggleScript() {
  return `<script>
  var wfdLang=localStorage.getItem('wfd_lang')||'en';
  function applyLang(l){wfdLang=l;localStorage.setItem('wfd_lang',l);
    document.documentElement.dir=l==='ar'?'rtl':'ltr';
    document.documentElement.lang=l;
    document.querySelectorAll('[data-en]').forEach(function(el){
      var val=l==='ar'?(el.getAttribute('data-ar')||el.getAttribute('data-en')):el.getAttribute('data-en');
      el.innerHTML=val;
    });
    if(typeof fillMonths==='function'){
      var sm=document.getElementById('sMonth'),em=document.getElementById('eMonth');
      if(sm){var sv=sm.value;fillMonths(sm,parseInt(sv));}
      if(em){var ev=em.value;fillMonths(em,parseInt(ev));}
      if(typeof onDateChange==='function')onDateChange();
    }
  }
  function toggleLang(){applyLang(wfdLang==='en'?'ar':'en');}
  document.addEventListener('DOMContentLoaded',function(){applyLang(wfdLang);});
  </script>`;
}

function darkModeScript() {
  return `<script>
  var wfdDark=localStorage.getItem('wfd_dark')==='true';
  function applyDark(d){wfdDark=d;localStorage.setItem('wfd_dark',d);
    document.body.classList.toggle('light-mode',!d);
  }
  function toggleDark(){applyDark(!wfdDark);}
  document.addEventListener('DOMContentLoaded',function(){applyDark(wfdDark);});
  </script>`;
}

function langToggleBtn() { return `<button onclick="toggleLang()" style="padding:8px 14px;border-radius:8px;border:1px solid rgba(77,166,255,0.3);background:rgba(77,166,255,0.08);color:#4da6ff;cursor:pointer;font-size:13px;font-weight:600;font-family:inherit;">AR/EN</button>`; }
function darkToggleBtn() { return `<button onclick="toggleDark()" style="padding:8px;border-radius:8px;border:1px solid rgba(77,166,255,0.3);background:rgba(77,166,255,0.08);cursor:pointer;font-size:16px;line-height:1;">&#127769;</button>`; }

function accessibilityHTML() {
  return `<div class="a11y-fab"><div class="a11y-tools" id="a11yTools">
    <button class="a11y-tool" onclick="toggleHC()" title="High Contrast" style="background:#000;color:#ffff00;border:2px solid #ffff00;">HC</button>
    <button class="a11y-tool" onclick="changeFontSize(1)" title="Increase Text" style="background:#2563eb;color:#fff;">A+</button>
    <button class="a11y-tool" onclick="changeFontSize(-1)" title="Decrease Text" style="background:#2563eb;color:#fff;">A-</button>
    </div><button class="a11y-main" onclick="document.getElementById('a11yTools').classList.toggle('open')">&#9855;</button></div>`;
}
function accessibilityJS() {
  return `<script>
  function toggleHC(){document.body.classList.toggle('high-contrast');}
  var baseFontSize=100;
  function changeFontSize(d){baseFontSize=Math.max(80,Math.min(150,baseFontSize+d*10));document.body.style.zoom=(baseFontSize/100);}
  </script>`;
}

function pageHead(title) {
  return `<!DOCTYPE html><html lang="en" dir="ltr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
  <title>${title} | Watan First Digital</title>
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>&#127958;</text></svg>">
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap" rel="stylesheet">
  ${langToggleScript()}${darkModeScript()}
  <style>
    *{margin:0;padding:0;box-sizing:border-box;}
    body{font-family:'Inter',sans-serif;background:#0a1628;color:#e0e8f0;min-height:100vh;}
    body.light-mode{background:#f0f4f8;color:#1a1a2e;}
    a{text-decoration:none;}
    .container{max-width:920px;margin:0 auto;padding:20px;}
    .card{background:#132a45;border:1px solid rgba(77,166,255,0.15);border-radius:16px;padding:24px;margin-bottom:20px;}
    body.light-mode .card{background:#fff;border-color:#e2e8f0;box-shadow:0 2px 8px rgba(0,0,0,0.06);}
    .btn{padding:10px 24px;background:linear-gradient(135deg,#2563eb,#4da6ff);color:#fff;border:none;border-radius:10px;cursor:pointer;font-size:14px;font-weight:600;font-family:inherit;transition:all .2s;}
    .btn:hover{transform:translateY(-1px);box-shadow:0 4px 15px rgba(37,99,235,0.3);}
    .btn-success{background:linear-gradient(135deg,#28a745,#34d058);}
    .btn-danger{background:linear-gradient(135deg,#dc3545,#ff6b7a);}
    .btn-outline{background:transparent;border:1px solid rgba(77,166,255,0.3);color:#4da6ff;}
    .input{width:100%;padding:12px 14px;font-size:14px;color:#fff;background:#0f2035;border:1.5px solid rgba(77,166,255,0.2);border-radius:10px;font-family:inherit;outline:none;transition:border .2s;}
    .input:focus{border-color:#4da6ff;}
    body.light-mode .input{background:#f8fafc;color:#1a1a2e;border-color:#d1d5db;}
    .label{display:block;font-size:13px;font-weight:600;color:#a0b4cc;margin-bottom:6px;}
    body.light-mode .label{color:#64748b;}
    .header{background:#0a1628;padding:14px 24px;display:flex;align-items:center;justify-content:space-between;border-bottom:3px solid #2563eb;flex-wrap:wrap;gap:10px;}
    body.light-mode .header{background:#fff;border-bottom-color:#2563eb;box-shadow:0 2px 8px rgba(0,0,0,0.06);}
    .header h1{font-size:18px;color:#fff;} body.light-mode .header h1{color:#1a1a2e;}
    .header h1 span{color:#4da6ff;}
    .nav{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
    .nav a,.nav button{padding:8px 14px;border-radius:8px;font-size:13px;font-weight:600;color:#4da6ff;background:rgba(77,166,255,0.08);border:1px solid rgba(77,166,255,0.2);cursor:pointer;font-family:inherit;transition:all .2s;}
    .nav a:hover,.nav button:hover{background:rgba(77,166,255,0.15);}
    .badge{display:inline-block;padding:3px 10px;border-radius:20px;font-size:11px;font-weight:700;}
    .badge-pending{background:#ffc107;color:#664d03;}
    .badge-approved{background:#28a745;color:#fff;}
    .badge-rejected{background:#dc3545;color:#fff;}
    .stat-card{background:rgba(77,166,255,0.08);border:1px solid rgba(77,166,255,0.15);border-radius:12px;padding:16px;text-align:center;}
    body.light-mode .stat-card{background:#f0f6ff;border-color:#d1e3ff;}
    .stat-num{font-size:28px;font-weight:700;color:#4da6ff;}
    .stat-label{font-size:12px;color:#a0b4cc;margin-top:4px;}
    .table-wrap{overflow-x:auto;border-radius:12px;border:1px solid rgba(77,166,255,0.15);}
    body.light-mode .table-wrap{border-color:#e2e8f0;}
    table{width:100%;border-collapse:collapse;font-size:13px;}
    thead{background:rgba(77,166,255,0.1);} body.light-mode thead{background:#f0f6ff;}
    th{padding:12px 14px;text-align:left;font-weight:600;color:#4da6ff;font-size:12px;text-transform:uppercase;}
    td{padding:10px 14px;border-top:1px solid rgba(77,166,255,0.08);}
    body.light-mode td{border-top-color:#f0f0f0;color:#333;}
    tbody tr:hover{background:rgba(77,166,255,0.04);}
    body.light-mode tbody tr:hover{background:#f8fafc;}
    .page-title{font-size:24px;margin-bottom:20px;} .page-title span{color:#4da6ff;}
    .footer{text-align:center;padding:30px;color:#4a6a8a;font-size:12px;}
    select.input{appearance:auto;}
    .a11y-fab{position:fixed;bottom:20px;left:20px;z-index:997;}
    .a11y-main{width:44px;height:44px;border-radius:50%;background:#2563eb;color:#fff;border:none;cursor:pointer;font-size:20px;box-shadow:0 4px 12px rgba(0,0,0,0.3);transition:transform .2s;}
    .a11y-main:hover{transform:scale(1.1);}
    .a11y-tools{display:none;flex-direction:column;gap:8px;margin-bottom:10px;}
    .a11y-tools.open{display:flex;}
    .a11y-tool{width:40px;height:40px;border-radius:50%;border:none;cursor:pointer;font-size:14px;font-weight:700;box-shadow:0 2px 8px rgba(0,0,0,0.2);transition:transform .2s;font-family:inherit;}
    body.high-contrast{background:#000!important;color:#fff!important;}
    body.high-contrast .card{background:#111!important;border-color:#ffc107!important;}
    body.high-contrast .header{background:#000!important;border-bottom-color:#ffc107!important;}
    body.high-contrast .input{background:#111!important;color:#fff!important;border-color:#ffc107!important;}
    body.high-contrast .stat-card{background:#111!important;border-color:#ffc107!important;}
    body.high-contrast .label{color:#ffc107!important;}
    body.high-contrast th{color:#ffc107!important;}
    body.high-contrast td{color:#fff!important;border-top-color:#333!important;}
    body.high-contrast .badge{font-weight:900!important;}
    body.high-contrast a{color:#ffc107!important;}
    body.high-contrast .btn{border:2px solid #ffc107!important;}
    body.high-contrast .header h1,body.high-contrast .header h1 span{color:#ffc107!important;}
    body.high-contrast .nav a,body.high-contrast .nav button{border-color:#ffc107!important;color:#ffc107!important;}
    body.high-contrast thead{background:rgba(255,193,7,0.15)!important;}
    @media(max-width:600px){.container{padding:12px;}.card{padding:16px;}.header{padding:10px 14px;}}
  </style>`;
}

// ── EXPRESS SETUP ──────────────────────────────────────────
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  secret: SESSION_SECRET, resave: false, saveUninitialized: false,
  cookie: { maxAge: 24*60*60*1000, secure: process.env.NODE_ENV==='production', sameSite: 'lax', httpOnly: true }
}));
app.use(autoLogin);

// ── ROUTES ─────────────────────────────────────────────────

// Landing / Login Page
app.get('/', (req, res) => {
  if (req.session && req.session.user) return res.redirect('/dashboard');
  res.send(`${pageHead('Login')}
  <body>
  <script>if(localStorage.getItem('wfd_dark')!=='true')document.body.classList.add('light-mode');</script>
  <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;">
    <div class="card" style="max-width:420px;width:100%;">
      <div style="text-align:center;margin-bottom:24px;">
        <div style="font-size:48px;margin-bottom:12px;">&#127958;</div>
        <h1 style="font-size:22px;"><span data-en="Leave Request System" data-ar="&#1606;&#1592;&#1575;&#1605; &#1591;&#1604;&#1576;&#1575;&#1578; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578;">Leave Request System</span></h1>
        <p style="color:#a0b4cc;font-size:13px;margin-top:6px;" data-en="Watan First Digital" data-ar="&#1608;&#1591;&#1606; &#1601;&#1610;&#1585;&#1587;&#1578; &#1583;&#1610;&#1580;&#1610;&#1578;&#1575;&#1604;">Watan First Digital</p>
      </div>
      <div id="loginTab" style="display:flex;gap:0;margin-bottom:20px;border-radius:10px;overflow:hidden;border:1px solid rgba(77,166,255,0.2);">
        <button onclick="showTab('login')" id="tabLogin" style="flex:1;padding:10px;background:#2563eb;color:#fff;border:none;cursor:pointer;font-weight:600;font-family:inherit;font-size:13px;" data-en="Login" data-ar="&#1583;&#1582;&#1608;&#1604;">Login</button>
        <button onclick="showTab('register')" id="tabRegister" style="flex:1;padding:10px;background:transparent;color:#4da6ff;border:none;cursor:pointer;font-weight:600;font-family:inherit;font-size:13px;" data-en="Register" data-ar="&#1578;&#1587;&#1580;&#1610;&#1604;">Register</button>
      </div>
      <!-- Login Form -->
      <div id="loginForm">
        <div id="loginErr" style="display:none;padding:10px;background:rgba(220,53,69,0.1);border:1px solid rgba(220,53,69,0.3);border-radius:8px;color:#ff6b7a;font-size:13px;margin-bottom:14px;"></div>
        <div style="margin-bottom:14px;"><label class="label" data-en="Email" data-ar="&#1575;&#1604;&#1576;&#1585;&#1610;&#1583;">Email</label><input type="email" id="lEmail" class="input" placeholder="email@example.com"></div>
        <div style="margin-bottom:18px;"><label class="label" data-en="Password" data-ar="&#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585;">Password</label><input type="password" id="lPass" class="input" placeholder="********" onkeydown="if(event.key==='Enter')doLogin()"></div>
        <button onclick="doLogin()" id="loginBtn" class="btn" style="width:100%;" data-en="Login" data-ar="&#1583;&#1582;&#1608;&#1604;">Login</button>
        <div style="text-align:center;margin-top:10px;"><a href="#" onclick="showTab('forgot');return false;" style="color:#4da6ff;font-size:12px;" data-en="Forgot Password?" data-ar="&#1606;&#1587;&#1610;&#1578; &#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585;&#1567;">Forgot Password?</a></div>
      </div>
      <!-- Forgot Password Form -->
      <div id="forgotForm" style="display:none;">
        <div id="forgotMsg" style="display:none;padding:10px;border-radius:8px;font-size:13px;margin-bottom:14px;"></div>
        <div style="margin-bottom:14px;"><label class="label" data-en="Email" data-ar="&#1575;&#1604;&#1576;&#1585;&#1610;&#1583;">Email</label><input type="email" id="fEmail" class="input" placeholder="email@example.com"></div>
        <button onclick="doForgot()" class="btn" style="width:100%;" data-en="Send New Password" data-ar="&#1573;&#1585;&#1587;&#1575;&#1604; &#1603;&#1604;&#1605;&#1577; &#1605;&#1585;&#1608;&#1585; &#1580;&#1583;&#1610;&#1583;&#1577;">Send New Password</button>
        <div style="text-align:center;margin-top:10px;"><a href="#" onclick="showTab('login');return false;" style="color:#4da6ff;font-size:12px;" data-en="Back to Login" data-ar="&#1575;&#1604;&#1593;&#1608;&#1583;&#1577; &#1604;&#1604;&#1583;&#1582;&#1608;&#1604;">Back to Login</a></div>
      </div>
      <!-- Register Form -->
      <div id="registerForm" style="display:none;">
        <div id="regErr" style="display:none;padding:10px;background:rgba(220,53,69,0.1);border:1px solid rgba(220,53,69,0.3);border-radius:8px;color:#ff6b7a;font-size:13px;margin-bottom:14px;"></div>
        <div style="margin-bottom:14px;"><label class="label" data-en="Full Name" data-ar="&#1575;&#1604;&#1575;&#1587;&#1605; &#1575;&#1604;&#1603;&#1575;&#1605;&#1604;">Full Name</label><input type="text" id="rName" class="input" placeholder="Ahmed Ali"></div>
        <div style="margin-bottom:14px;"><label class="label" data-en="Email" data-ar="&#1575;&#1604;&#1576;&#1585;&#1610;&#1583;">Email</label><input type="email" id="rEmail" class="input" placeholder="email@example.com"></div>
        <div style="margin-bottom:14px;"><label class="label" data-en="Department" data-ar="&#1575;&#1604;&#1602;&#1587;&#1605;">Department</label>
          <select id="rDept" class="input"><option>Design</option><option>Development</option><option>Digital Marketing</option><option>Business Development</option><option>Administration</option></select></div>
        <div style="margin-bottom:18px;"><label class="label" data-en="Password" data-ar="&#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585;">Password</label><input type="password" id="rPass" class="input" placeholder="Min 8 chars" onkeydown="if(event.key==='Enter')doRegister()"></div>
        <button onclick="doRegister()" id="regBtn" class="btn" style="width:100%;" data-en="Create Account" data-ar="&#1573;&#1606;&#1588;&#1575;&#1569; &#1581;&#1587;&#1575;&#1576;">Create Account</button>
      </div>
      <div style="text-align:center;margin-top:16px;">
        <a href="/admin/login" style="color:#4da6ff;font-size:12px;" data-en="HR Admin Login" data-ar="&#1583;&#1582;&#1608;&#1604; &#1605;&#1583;&#1610;&#1585; HR">HR Admin Login &rarr;</a>
      </div>
      <div style="text-align:center;margin-top:10px;">
        <a href="https://watan-feedback.onrender.com" style="color:#4ade80;font-size:12px;" data-en="&larr; Back to Feedback System" data-ar="&larr; &#1575;&#1604;&#1593;&#1608;&#1583;&#1577; &#1604;&#1606;&#1592;&#1575;&#1605; &#1575;&#1604;&#1578;&#1602;&#1610;&#1610;&#1605;">&larr; Back to Feedback System</a>
      </div>
      <div style="text-align:center;margin-top:12px;">${langToggleBtn()} ${darkToggleBtn()}</div>
    </div>
  </div>
  <script>
  function showTab(t){
    document.getElementById('loginForm').style.display=t==='login'?'block':'none';
    document.getElementById('registerForm').style.display=t==='register'?'block':'none';
    document.getElementById('forgotForm').style.display=t==='forgot'?'block':'none';
    document.getElementById('tabLogin').style.background=(t==='login'||t==='forgot')?'#2563eb':'transparent';
    document.getElementById('tabLogin').style.color=(t==='login'||t==='forgot')?'#fff':'#4da6ff';
    document.getElementById('tabRegister').style.background=t==='register'?'#2563eb':'transparent';
    document.getElementById('tabRegister').style.color=t==='register'?'#fff':'#4da6ff';
  }
  async function doForgot(){
    var e=document.getElementById('fEmail').value.trim(),msg=document.getElementById('forgotMsg');
    msg.style.display='none';
    if(!e){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Please enter your email.';return;}
    try{var r=await fetch('/api/forgot-password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e})});var d=await r.json();
      if(d.success){msg.style.display='block';msg.style.background='rgba(40,167,69,0.1)';msg.style.color='#4ade80';msg.textContent='New password sent to your email! Check your inbox.';}
      else{msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent=d.message;}}
    catch(x){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Network error.';}
  }
  async function doLogin(){
    var e=document.getElementById('lEmail').value.trim(),p=document.getElementById('lPass').value,err=document.getElementById('loginErr');
    err.style.display='none';if(!e||!p){err.style.display='block';err.textContent='Fill in all fields.';return;}
    try{var r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e,password:p})});var d=await r.json();
      if(d.success){window.location.href='/dashboard';}
      else{err.style.display='block';err.textContent=d.message;}}
    catch(x){err.style.display='block';err.textContent='Network error.';}
  }
  async function doRegister(){
    var n=document.getElementById('rName').value.trim(),e=document.getElementById('rEmail').value.trim(),p=document.getElementById('rPass').value,dept=document.getElementById('rDept').value,err=document.getElementById('regErr');
    err.style.display='none';if(!n||!e||!p){err.style.display='block';err.textContent='Fill in all fields.';return;}
    if(p.length<8){err.style.display='block';err.textContent='Password must be at least 8 characters.';return;}
    try{var r=await fetch('/api/register',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:n,email:e,password:p,department:dept})});var d=await r.json();
      if(d.success){window.location.href='/dashboard';}
      else{err.style.display='block';err.textContent=d.message;}}
    catch(x){err.style.display='block';err.textContent='Network error.';}
  }
  </script></body></html>`);
});

// Admin Login Page
app.get('/admin/login', (req, res) => {
  if (req.session && req.session.admin) return res.redirect('/admin/dashboard');
  res.send(`${pageHead('HR Login')}
  <body>
  <script>if(localStorage.getItem('wfd_dark')!=='true')document.body.classList.add('light-mode');</script>
  <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;">
    <div class="card" style="max-width:400px;width:100%;">
      <div style="text-align:center;margin-bottom:24px;">
        <div style="font-size:48px;margin-bottom:12px;">&#128274;</div>
        <h1 style="font-size:20px;" data-en="HR Admin" data-ar="&#1605;&#1583;&#1610;&#1585; &#1575;&#1604;&#1605;&#1608;&#1575;&#1585;&#1583; &#1575;&#1604;&#1576;&#1588;&#1585;&#1610;&#1577;">HR <span style="color:#4da6ff;">Admin</span></h1>
      </div>
      <div id="aErr" style="display:none;padding:10px;background:rgba(220,53,69,0.1);border:1px solid rgba(220,53,69,0.3);border-radius:8px;color:#ff6b7a;font-size:13px;margin-bottom:14px;"></div>
      <div style="margin-bottom:14px;"><label class="label" data-en="Email" data-ar="&#1575;&#1604;&#1576;&#1585;&#1610;&#1583;">Email</label><input type="email" id="aEmail" class="input" value="admin@watanfirst.com"></div>
      <div style="margin-bottom:18px;"><label class="label" data-en="Password" data-ar="&#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585;">Password</label><input type="password" id="aPass" class="input" onkeydown="if(event.key==='Enter')adminLogin()"></div>
      <button onclick="adminLogin()" class="btn" style="width:100%;" data-en="Login" data-ar="&#1583;&#1582;&#1608;&#1604;">Login</button>
      <div style="text-align:center;margin-top:16px;">
        <a href="/" style="color:#4da6ff;font-size:12px;" data-en="&larr; Back to Employee Login" data-ar="&larr; &#1575;&#1604;&#1593;&#1608;&#1583;&#1577; &#1604;&#1589;&#1601;&#1581;&#1577; &#1575;&#1604;&#1605;&#1608;&#1592;&#1601;">&larr; Back to Employee Login</a>
      </div>
      <div style="text-align:center;margin-top:12px;">${langToggleBtn()} ${darkToggleBtn()}</div>
    </div>
  </div>
  <script>
  async function adminLogin(){
    var e=document.getElementById('aEmail').value.trim(),p=document.getElementById('aPass').value,err=document.getElementById('aErr');
    err.style.display='none';
    try{var r=await fetch('/api/admin-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:e,password:p})});var d=await r.json();
      if(d.success){window.location.href='/admin/dashboard';}
      else{err.style.display='block';err.textContent=d.message;}}
    catch(x){err.style.display='block';err.textContent='Error.';}
  }
  </script></body></html>`);
});

// ── AUTH API ───────────────────────────────────────────────
app.post('/api/register', authLimiter, (req, res) => {
  try {
    const { name, email, password, department } = req.body;
    if (!name||!email||!password) return res.status(400).json({success:false,message:'All fields required.'});
    if (password.length < 8) return res.status(400).json({success:false,message:'Password min 8 characters.'});
    const existing = dbGet('SELECT id FROM users WHERE LOWER(email)=LOWER(?)', [email.trim()]);
    if (existing) return res.status(400).json({success:false,message:'Account already exists.'});
    const id = uuidv4(), hash = bcrypt.hashSync(password, 10);
    const rememberToken = crypto.randomBytes(32).toString('hex');
    dbRun('INSERT INTO users (id,full_name,email,password_hash,department,role,is_admin,remember_token) VALUES (?,?,?,?,?,?,?,?)', [id, name.trim(), email.trim().toLowerCase(), hash, department||'General', 'employee', 0, rememberToken]);
    cloudInsert('lv_users', {id, full_name:name.trim(), email:email.trim().toLowerCase(), password_hash:hash, department:department||'General', role:'employee', is_admin:0, leave_vacation:21, leave_sick:10, leave_personal:5, leave_emergency:3, used_vacation:0, used_sick:0, used_personal:0, used_emergency:0, remember_token:rememberToken, created_at:new Date().toISOString()});
    req.session.user = { id, name: name.trim(), email: email.trim().toLowerCase(), department: department||'General' };
    setRememberCookie(res, rememberToken);
    res.json({success:true});
  } catch(e) { console.error('[ERROR] Register:', e.message); res.status(500).json({success:false,message:'Server error.'}); }
});

app.post('/api/login', authLimiter, (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email||!password) return res.status(400).json({success:false,message:'Email and password required.'});
    const user = dbGet('SELECT * FROM users WHERE LOWER(email)=LOWER(?)', [email.trim()]);
    if (!user||!user.password_hash) return res.status(401).json({success:false,message:'Invalid email or password.'});
    if (!bcrypt.compareSync(password, user.password_hash)) return res.status(401).json({success:false,message:'Invalid email or password.'});
    if (user.is_admin) return res.status(403).json({success:false,message:'Use the HR Admin login page.'});
    const rememberToken = crypto.randomBytes(32).toString('hex');
    dbRun('UPDATE users SET remember_token=? WHERE id=?', [rememberToken, user.id]);
    cloudUpdate('lv_users', user.id, {remember_token: rememberToken});
    req.session.user = { id: user.id, name: user.full_name, email: user.email, department: user.department };
    setRememberCookie(res, rememberToken);
    res.json({success:true});
  } catch(e) { console.error('[ERROR] Login:', e.message); res.status(500).json({success:false,message:'Server error.'}); }
});

app.post('/api/admin-login', authLimiter, (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email||!password) return res.status(400).json({success:false,message:'Email and password required.'});
    const user = dbGet('SELECT * FROM users WHERE LOWER(email)=LOWER(?)', [email.trim()]);
    if (!user||!user.password_hash) return res.status(401).json({success:false,message:'Invalid email or password.'});
    if (!bcrypt.compareSync(password, user.password_hash)) return res.status(401).json({success:false,message:'Invalid email or password.'});
    if (!user.is_admin) return res.status(403).json({success:false,message:'Not an admin account.'});
    const rememberToken = crypto.randomBytes(32).toString('hex');
    dbRun('UPDATE users SET remember_token=? WHERE id=?', [rememberToken, user.id]);
    cloudUpdate('lv_users', user.id, {remember_token: rememberToken});
    req.session.admin = { id: user.id, name: user.full_name, email: user.email };
    setRememberCookie(res, rememberToken);
    res.json({success:true});
  } catch(e) { console.error('[ERROR] Admin login:', e.message); res.status(500).json({success:false,message:'Server error.'}); }
});

app.post('/api/forgot-password', authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({success:false,message:'Email is required.'});
    const user = dbGet('SELECT * FROM users WHERE LOWER(email)=LOWER(?)', [email.trim()]);
    if (!user) return res.status(404).json({success:false,message:'No account found with this email.'});

    // Generate random 10-char password
    const newPass = crypto.randomBytes(5).toString('hex');
    const hash = bcrypt.hashSync(newPass, 10);
    dbRun('UPDATE users SET password_hash=? WHERE id=?', [hash, user.id]);
    cloudUpdate('lv_users', user.id, {password_hash: hash});

    // Send email
    const sent = await sendBrevoEmail(user.email, 'Password Reset - Watan Leave System',
      '<div style="font-family:Arial;max-width:500px;margin:0 auto;padding:30px;text-align:center;">' +
      '<h2 style="color:#2563eb;">Password Reset</h2>' +
      '<p>Hi <strong>' + escapeHtml(user.full_name) + '</strong>,</p>' +
      '<p>Your new temporary password is:</p>' +
      '<div style="background:#f0f6ff;padding:16px;border-radius:10px;margin:16px 0;font-size:24px;font-weight:700;letter-spacing:3px;color:#2563eb;">' + newPass + '</div>' +
      '<p style="color:#666;font-size:13px;">Please login and change your password from your profile.</p>' +
      '</div>');

    if (sent) {
      console.log('[OK] Password reset for:', user.email);
      res.json({success:true});
    } else {
      res.status(500).json({success:false,message:'Could not send email. Try again later.'});
    }
  } catch(e) { console.error('[ERROR] Forgot password:', e.message); res.status(500).json({success:false,message:'Server error.'}); }
});

app.get('/logout', (req, res) => {
  if (req.session && req.session.user) {
    dbRun('UPDATE users SET remember_token=NULL WHERE id=?', [req.session.user.id]);
    cloudUpdate('lv_users', req.session.user.id, {remember_token: null});
  }
  clearRememberCookie(res);
  req.session.destroy();
  res.redirect('/');
});
app.get('/admin/logout', (req, res) => {
  if (req.session && req.session.admin) {
    dbRun('UPDATE users SET remember_token=NULL WHERE id=?', [req.session.admin.id]);
    cloudUpdate('lv_users', req.session.admin.id, {remember_token: null});
  }
  clearRememberCookie(res);
  if(req.session) req.session.destroy();
  res.redirect('/admin/login');
});

// ── EMPLOYEE DASHBOARD ─────────────────────────────────────
app.get('/dashboard', requireAuth, (req, res) => {
  const user = dbGet('SELECT * FROM users WHERE id=?', [req.session.user.id]);
  if (!user) { req.session.destroy(); return res.redirect('/'); }
  const myLeaves = dbAll('SELECT * FROM leave_requests WHERE user_id=? ORDER BY created_at DESC', [user.id]);
  const pending = myLeaves.filter(l => l.status === 'Pending').length;
  const approved = myLeaves.filter(l => l.status === 'Approved').length;
  const unreadNotifs = dbAll('SELECT * FROM notifications WHERE user_id=? AND is_read=0 ORDER BY created_at DESC', [user.id]);
  const notifCount = unreadNotifs.length;

  const leaveRows = myLeaves.map(l => {
    const sc = l.status==='Approved'?'badge-approved':l.status==='Rejected'?'badge-rejected':l.status==='Cancelled'?'badge-rejected':l.status==='Revoked'?'badge-rejected':'badge-pending';
    const typeEmoji = l.type==='Vacation'?'&#127958;':l.type==='Sick'?'&#129298;':l.type==='Personal'?'&#128100;':'&#128680;';
    const cancelBtn = l.status==='Pending' ? '<button onclick="cancelLeave(\'' + l.id + '\')" class="btn btn-danger" style="padding:2px 10px;font-size:10px;margin-top:4px;">Cancel</button>' : '';
    return '<tr>' +
      '<td>' + typeEmoji + ' ' + escapeHtml(l.type) + '</td>' +
      '<td style="white-space:nowrap;">' + l.start_date + '</td><td style="white-space:nowrap;">' + l.end_date + '</td><td style="text-align:center;">' + l.days + '</td>' +
      '<td>' + escapeHtml(l.reason||'—') + '</td>' +
      '<td><span class="badge ' + sc + '">' + l.status + '</span>' + cancelBtn + '</td>' +
      '<td style="font-size:12px;color:#a0b4cc;">' + (l.review_comment||'—') + '</td>' +
      '<td style="font-size:12px;color:#a0b4cc;">' + (l.created_at ? l.created_at.split(' ')[0] : '') + '</td>' +
    '</tr>';
  }).join('');

  res.send(`${pageHead('Dashboard')}
  <body>
  <script>if(localStorage.getItem('wfd_dark')!=='true')document.body.classList.add('light-mode');</script>
  <div class="header">
    <h1 data-en="Leave System" data-ar="&#1606;&#1592;&#1575;&#1605; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578;">&#127958; Leave <span>System</span></h1>
    <div class="nav">
      <a href="/dashboard" data-en="Dashboard" data-ar="&#1604;&#1608;&#1581;&#1577; &#1575;&#1604;&#1578;&#1581;&#1603;&#1605;">Dashboard</a>
      <a href="/profile" data-en="&#128100; Profile" data-ar="&#128100; &#1575;&#1604;&#1605;&#1604;&#1601;">&#128100; Profile</a>
      <a href="/dashboard" onclick="toggleNotifs();return false;" style="position:relative;" data-en="&#128276; Notifications" data-ar="&#128276; &#1573;&#1588;&#1593;&#1575;&#1585;&#1575;&#1578;">&#128276;${notifCount > 0 ? ' <span style="background:#dc3545;color:#fff;border-radius:50%;padding:1px 6px;font-size:10px;position:relative;top:-2px;">' + notifCount + '</span>' : ''}</a>
      <a href="https://watan-feedback.onrender.com" target="_blank" style="background:rgba(40,167,69,0.12);border-color:rgba(40,167,69,0.3);color:#4ade80;" data-en="&#128172; Feedback System" data-ar="&#128172; &#1606;&#1592;&#1575;&#1605; &#1575;&#1604;&#1578;&#1602;&#1610;&#1610;&#1605;">&#128172; Feedback System</a>
      ${langToggleBtn()} ${darkToggleBtn()}
      <a href="/logout" style="background:rgba(220,53,69,0.15);color:#ff6b7a;border-color:rgba(220,53,69,0.3);" data-en="Logout" data-ar="&#1582;&#1585;&#1608;&#1580;">Logout</a>
    </div>
  </div>
  ${accessibilityHTML()}${accessibilityJS()}
  <!-- Notification Panel -->
  <div id="notifPanel" style="display:none;position:fixed;top:60px;right:20px;width:340px;max-height:400px;overflow-y:auto;background:#132a45;border:1px solid rgba(77,166,255,0.3);border-radius:12px;padding:16px;z-index:998;box-shadow:0 8px 30px rgba(0,0,0,0.4);">
    <h3 style="margin-bottom:10px;font-size:14px;color:#4da6ff;" data-en="Notifications" data-ar="&#1575;&#1604;&#1573;&#1588;&#1593;&#1575;&#1585;&#1575;&#1578;">Notifications</h3>
    ${unreadNotifs.length === 0 ? '<p style="color:#a0b4cc;font-size:12px;">No new notifications.</p>' :
      unreadNotifs.map(n => '<div style="padding:8px;background:rgba(77,166,255,0.06);border-radius:8px;margin-bottom:6px;font-size:12px;">' + escapeHtml(n.message) + '<div style="color:#a0b4cc;font-size:10px;margin-top:4px;">' + (n.created_at||'').split('T')[0] + '</div></div>').join('')}
    ${notifCount > 0 ? '<button onclick="markNotifsRead()" class="btn btn-outline" style="width:100%;margin-top:8px;padding:6px;font-size:11px;" data-en="Mark all read" data-ar="&#1578;&#1581;&#1583;&#1610;&#1583; &#1575;&#1604;&#1603;&#1604; &#1603;&#1605;&#1602;&#1585;&#1608;&#1569;">Mark all read</button>' : ''}
  </div>
  <div class="container">
    <p style="margin-bottom:20px;font-size:16px;">Welcome, <strong>${escapeHtml(user.full_name)}</strong> &mdash; ${escapeHtml(user.department)}</p>

    <!-- Leave Balance -->
    <div class="card">
      <h2 style="margin-bottom:16px;font-size:16px;" data-en="My Leave Balance" data-ar="&#1585;&#1589;&#1610;&#1583; &#1573;&#1580;&#1575;&#1586;&#1575;&#1578;&#1610;">&#128202; My Leave Balance</h2>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;">
        <div class="stat-card"><div style="font-size:22px;">&#127958;</div><div class="stat-num">${user.leave_vacation - user.used_vacation}</div><div class="stat-label" data-en="Vacation (of ${user.leave_vacation})" data-ar="&#1593;&#1575;&#1583;&#1610;&#1577; (&#1605;&#1606; ${user.leave_vacation})">Vacation (of ${user.leave_vacation})</div></div>
        <div class="stat-card"><div style="font-size:22px;">&#129298;</div><div class="stat-num">${user.leave_sick - user.used_sick}</div><div class="stat-label" data-en="Sick (of ${user.leave_sick})" data-ar="&#1605;&#1585;&#1590;&#1610;&#1577; (&#1605;&#1606; ${user.leave_sick})">Sick (of ${user.leave_sick})</div></div>
        <div class="stat-card"><div style="font-size:22px;">&#128100;</div><div class="stat-num">${user.leave_personal - user.used_personal}</div><div class="stat-label" data-en="Personal (of ${user.leave_personal})" data-ar="&#1588;&#1582;&#1589;&#1610;&#1577; (&#1605;&#1606; ${user.leave_personal})">Personal (of ${user.leave_personal})</div></div>
        <div class="stat-card"><div style="font-size:22px;">&#128680;</div><div class="stat-num">${user.leave_emergency - user.used_emergency}</div><div class="stat-label" data-en="Emergency (of ${user.leave_emergency})" data-ar="&#1591;&#1575;&#1585;&#1574;&#1577; (&#1605;&#1606; ${user.leave_emergency})">Emergency (of ${user.leave_emergency})</div></div>
      </div>
    </div>

    <!-- Request Leave Form -->
    <div class="card" style="border-left:4px solid #2563eb;">
      <h2 style="margin-bottom:16px;font-size:16px;" data-en="Request Leave" data-ar="&#1591;&#1604;&#1576; &#1573;&#1580;&#1575;&#1586;&#1577;">&#128221; Request Leave</h2>
      <div id="reqMsg" style="display:none;padding:10px;border-radius:8px;font-size:13px;margin-bottom:14px;"></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
        <div><label class="label" data-en="Leave Type" data-ar="&#1606;&#1608;&#1593; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1577;">Leave Type</label>
          <select id="leaveType" class="input"><option value="Vacation" data-en="Vacation" data-ar="&#1573;&#1580;&#1575;&#1586;&#1577; &#1593;&#1575;&#1583;&#1610;&#1577;">Vacation</option><option value="Sick" data-en="Sick" data-ar="&#1573;&#1580;&#1575;&#1586;&#1577; &#1605;&#1585;&#1590;&#1610;&#1577;">Sick</option><option value="Personal" data-en="Personal" data-ar="&#1573;&#1580;&#1575;&#1586;&#1577; &#1588;&#1582;&#1589;&#1610;&#1577;">Personal</option><option value="Emergency" data-en="Emergency" data-ar="&#1573;&#1580;&#1575;&#1586;&#1577; &#1591;&#1575;&#1585;&#1574;&#1577;">Emergency</option></select></div>
        <div></div>
        <div><label class="label" data-en="Start Date" data-ar="&#1605;&#1606; &#1578;&#1575;&#1585;&#1610;&#1582;">Start Date</label>
          <div style="display:flex;gap:6px;">
            <select id="sDay" class="input" style="flex:0.8;" onchange="onDateChange()"></select>
            <select id="sMonth" class="input" style="flex:1.2;" onchange="onDateChange()"></select>
            <select id="sYear" class="input" style="flex:0.8;" onchange="onDateChange()"></select>
          </div></div>
        <div><label class="label" data-en="End Date" data-ar="&#1573;&#1604;&#1609; &#1578;&#1575;&#1585;&#1610;&#1582;">End Date</label>
          <div style="display:flex;gap:6px;">
            <select id="eDay" class="input" style="flex:0.8;" onchange="onDateChange()"></select>
            <select id="eMonth" class="input" style="flex:1.2;" onchange="onDateChange()"></select>
            <select id="eYear" class="input" style="flex:0.8;" onchange="onDateChange()"></select>
          </div></div>
      </div>
      <div id="daysInfo" style="display:none;margin-top:10px;padding:10px 14px;border-radius:8px;font-size:13px;"></div>
      <div style="margin-top:14px;"><label class="label" data-en="Reason (optional)" data-ar="&#1575;&#1604;&#1587;&#1576;&#1576; (&#1575;&#1582;&#1578;&#1610;&#1575;&#1585;&#1610;)">Reason (optional)</label><textarea id="reason" class="input" rows="2" style="resize:vertical;" placeholder="Why do you need this leave?"></textarea></div>
      <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap;">
        <button onclick="submitLeave()" class="btn" data-en="Submit Request" data-ar="&#1573;&#1585;&#1587;&#1575;&#1604; &#1575;&#1604;&#1591;&#1604;&#1576;">&#128228; Submit Request</button>
        <button onclick="getAiSuggestions()" class="btn" style="background:linear-gradient(135deg,#8b5cf6,#a78bfa);" data-en="&#129302; AI Suggestions" data-ar="&#129302; &#1575;&#1602;&#1578;&#1585;&#1575;&#1581;&#1575;&#1578; &#1584;&#1603;&#1610;&#1577;">&#129302; AI Suggestions</button>
        <button onclick="checkConflicts()" class="btn btn-outline" data-en="&#128269; Check Conflicts" data-ar="&#128269; &#1601;&#1581;&#1589; &#1575;&#1604;&#1578;&#1593;&#1575;&#1585;&#1590;">&#128269; Check Conflicts</button>
      </div>
      <div id="aiSuggestBox" style="display:none;margin-top:12px;padding:14px;background:rgba(139,92,246,0.08);border:1px solid rgba(139,92,246,0.2);border-radius:10px;font-size:13px;line-height:1.6;white-space:pre-wrap;"></div>
      <div id="conflictBox" style="display:none;margin-top:12px;padding:14px;border-radius:10px;font-size:13px;line-height:1.6;"></div>
    </div>

    <!-- My Leave History -->
    <div class="card">
      <h2 style="margin-bottom:16px;font-size:16px;" data-en="My Leave History (${myLeaves.length})" data-ar="&#1587;&#1580;&#1604; &#1573;&#1580;&#1575;&#1586;&#1575;&#1578;&#1610; (${myLeaves.length})">&#128203; My Leave History (${myLeaves.length})</h2>
      ${myLeaves.length === 0 ? '<p style="text-align:center;color:#a0b4cc;padding:20px;" data-en="No leave requests yet." data-ar="&#1604;&#1575; &#1578;&#1608;&#1580;&#1583; &#1591;&#1604;&#1576;&#1575;&#1578; &#1576;&#1593;&#1583;.">No leave requests yet.</p>' : `
      <div class="table-wrap">
        <table>
          <thead><tr><th data-en="Type" data-ar="&#1575;&#1604;&#1606;&#1608;&#1593;">Type</th><th data-en="From" data-ar="&#1605;&#1606;">From</th><th data-en="To" data-ar="&#1573;&#1604;&#1609;">To</th><th data-en="Days" data-ar="&#1571;&#1610;&#1575;&#1605;">Days</th><th data-en="Reason" data-ar="&#1575;&#1604;&#1587;&#1576;&#1576;">Reason</th><th data-en="Status" data-ar="&#1575;&#1604;&#1581;&#1575;&#1604;&#1577;">Status</th><th data-en="HR Comment" data-ar="&#1578;&#1593;&#1604;&#1610;&#1602; HR">HR Comment</th><th data-en="Date" data-ar="&#1575;&#1604;&#1578;&#1575;&#1585;&#1610;&#1582;">Date</th></tr></thead>
          <tbody>${leaveRows}</tbody>
        </table>
      </div>`}
    </div>
  </div>
  <div class="footer">&copy; ${new Date().getFullYear()} Watan First Digital.</div>
  <script>
  var monthNamesEn=['January','February','March','April','May','June','July','August','September','October','November','December'];
  var monthNamesAr=['&#1610;&#1606;&#1575;&#1610;&#1585;','&#1601;&#1576;&#1585;&#1575;&#1610;&#1585;','&#1605;&#1575;&#1585;&#1587;','&#1571;&#1576;&#1585;&#1610;&#1604;','&#1605;&#1575;&#1610;&#1608;','&#1610;&#1608;&#1606;&#1610;&#1608;','&#1610;&#1608;&#1604;&#1610;&#1608;','&#1571;&#1594;&#1587;&#1591;&#1587;','&#1587;&#1576;&#1578;&#1605;&#1576;&#1585;','&#1571;&#1603;&#1578;&#1608;&#1576;&#1585;','&#1606;&#1608;&#1601;&#1605;&#1576;&#1585;','&#1583;&#1610;&#1587;&#1605;&#1576;&#1585;'];
  function getMonthNames(){return wfdLang==='ar'?monthNamesAr:monthNamesEn;}
  function fillDays(sel,max,selected){
    sel.innerHTML='';for(var i=1;i<=max;i++){var o=document.createElement('option');o.value=i;o.textContent=i;if(i===selected)o.selected=true;sel.appendChild(o);}
  }
  function fillMonths(sel,selected){
    var names=getMonthNames();sel.innerHTML='';for(var i=0;i<12;i++){var o=document.createElement('option');o.value=i;o.innerHTML=names[i];if(i===selected)o.selected=true;sel.appendChild(o);}
  }
  function fillYears(sel,selected){
    sel.innerHTML='';var cy=new Date().getFullYear();
    for(var y=cy;y<=cy+2;y++){var o=document.createElement('option');o.value=y;o.textContent=y;if(y===selected)o.selected=true;sel.appendChild(o);}
  }
  function daysInMonth(m,y){return new Date(y,m+1,0).getDate();}
  function getDropDate(prefix){
    var d=parseInt(document.getElementById(prefix+'Day').value);
    var m=parseInt(document.getElementById(prefix+'Month').value);
    var y=parseInt(document.getElementById(prefix+'Year').value);
    return new Date(y,m,d);
  }
  function getDropDateStr(prefix){
    var d=parseInt(document.getElementById(prefix+'Day').value);
    var m=parseInt(document.getElementById(prefix+'Month').value)+1;
    var y=parseInt(document.getElementById(prefix+'Year').value);
    return y+'-'+String(m).padStart(2,'0')+'-'+String(d).padStart(2,'0');
  }
  function updateDays(prefix){
    var m=parseInt(document.getElementById(prefix+'Month').value);
    var y=parseInt(document.getElementById(prefix+'Year').value);
    var curDay=parseInt(document.getElementById(prefix+'Day').value)||1;
    var max=daysInMonth(m,y);
    if(curDay>max)curDay=max;
    fillDays(document.getElementById(prefix+'Day'),max,curDay);
  }
  (function(){
    var today=new Date();
    var tomorrow=new Date(today);tomorrow.setDate(tomorrow.getDate()+1);
    fillDays(document.getElementById('sDay'),daysInMonth(today.getMonth(),today.getFullYear()),today.getDate());
    fillMonths(document.getElementById('sMonth'),today.getMonth());
    fillYears(document.getElementById('sYear'),today.getFullYear());
    fillDays(document.getElementById('eDay'),daysInMonth(tomorrow.getMonth(),tomorrow.getFullYear()),tomorrow.getDate());
    fillMonths(document.getElementById('eMonth'),tomorrow.getMonth());
    fillYears(document.getElementById('eYear'),tomorrow.getFullYear());
    onDateChange();
  })();
  function onDateChange(){
    updateDays('s');updateDays('e');
    var sd=getDropDate('s'),ed=getDropDate('e'),info=document.getElementById('daysInfo');
    var today=new Date();today.setHours(0,0,0,0);sd.setHours(0,0,0,0);ed.setHours(0,0,0,0);
    if(sd<today){info.style.display='block';info.style.background='rgba(220,53,69,0.1)';info.style.color='#ff6b7a';info.innerHTML=wfdLang==='ar'?'&#9888; &#1607;&#1584;&#1575; &#1575;&#1604;&#1578;&#1575;&#1585;&#1610;&#1582; &#1602;&#1583; &#1605;&#1590;&#1609;! &#1575;&#1582;&#1578;&#1585; &#1578;&#1575;&#1585;&#1610;&#1582; &#1605;&#1587;&#1578;&#1602;&#1576;&#1604;&#1610;.':'&#9888; This start date has already passed! Please choose a future date.';return;}
    if(ed<sd){info.style.display='block';info.style.background='rgba(220,53,69,0.1)';info.style.color='#ff6b7a';info.innerHTML=wfdLang==='ar'?'&#9888; &#1578;&#1575;&#1585;&#1610;&#1582; &#1575;&#1604;&#1575;&#1606;&#1578;&#1607;&#1575;&#1569; &#1610;&#1580;&#1576; &#1571;&#1606; &#1610;&#1603;&#1608;&#1606; &#1576;&#1593;&#1583; &#1578;&#1575;&#1585;&#1610;&#1582; &#1575;&#1604;&#1576;&#1583;&#1575;&#1610;&#1577;.':'&#9888; End date must be after start date.';return;}
    var days=Math.ceil((ed-sd)/(1000*60*60*24))+1;
    var weekendDays=0;var cur=new Date(sd);
    while(cur<=ed){var dow=cur.getDay();if(dow===5||dow===6)weekendDays++;cur.setDate(cur.getDate()+1);}
    var workDays=days-weekendDays;
    var msg='';
    if(wfdLang==='ar'){
      msg='&#128197; <strong>'+days+'</strong> &#1610;&#1608;&#1605; &#1573;&#1580;&#1605;&#1575;&#1604;&#1610;';
      if(weekendDays>0){msg+=' &mdash; &#1610;&#1588;&#1605;&#1604; <strong>'+weekendDays+'</strong> &#1610;&#1608;&#1605; &#1593;&#1591;&#1604;&#1577; (&#1580;&#1605;&#1593;&#1577;/&#1587;&#1576;&#1578;)';}
      msg+=' &mdash; <strong>'+workDays+'</strong> &#1610;&#1608;&#1605; &#1593;&#1605;&#1604;';
    } else {
      msg='&#128197; <strong>'+days+' day'+(days>1?'s':'')+'</strong> total';
      if(weekendDays>0){msg+=' &mdash; includes <strong>'+weekendDays+'</strong> weekend day'+(weekendDays>1?'s':'')+' (Fri/Sat)';}
      msg+=' &mdash; <strong>'+workDays+'</strong> working day'+(workDays>1?'s':'');
    }
    // Saudi holidays check
    var saudiHolidays=[[2,22,'Founding Day','&#1610;&#1608;&#1605; &#1575;&#1604;&#1578;&#1571;&#1587;&#1610;&#1587;'],[9,23,'National Day','&#1575;&#1604;&#1610;&#1608;&#1605; &#1575;&#1604;&#1608;&#1591;&#1606;&#1610;']];
    var eidDates=[[2027,3,30,4,1,'Eid Al Fitr','&#1593;&#1610;&#1583; &#1575;&#1604;&#1601;&#1591;&#1585;'],[2027,6,6,6,9,'Eid Al Adha','&#1593;&#1610;&#1583; &#1575;&#1604;&#1571;&#1590;&#1581;&#1609;'],[2026,3,30,4,1,'Eid Al Fitr','&#1593;&#1610;&#1583; &#1575;&#1604;&#1601;&#1591;&#1585;'],[2026,6,16,6,19,'Eid Al Adha','&#1593;&#1610;&#1583; &#1575;&#1604;&#1571;&#1590;&#1581;&#1609;']];
    var holidayHits=[];
    var chk=new Date(sd);
    while(chk<=ed){
      var cm=chk.getMonth()+1,cd=chk.getDate(),cy=chk.getFullYear();
      for(var h=0;h<saudiHolidays.length;h++){if(saudiHolidays[h][0]===cm&&saudiHolidays[h][1]===cd)holidayHits.push(wfdLang==='ar'?saudiHolidays[h][3]:saudiHolidays[h][2]);}
      for(var e=0;e<eidDates.length;e++){var ei=eidDates[e];if(cy===ei[0]&&cm===ei[1]&&cd>=ei[2]&&cm<=ei[3]&&cd<=ei[4])holidayHits.push(wfdLang==='ar'?ei[6]:ei[5]);}
      chk.setDate(chk.getDate()+1);
    }
    if(holidayHits.length>0){
      var unique=[...new Set(holidayHits)];
      msg+='<br>'+(wfdLang==='ar'?'&#127470;&#127480; &#1610;&#1588;&#1605;&#1604; &#1593;&#1591;&#1604;&#1577; &#1585;&#1587;&#1605;&#1610;&#1577;: ':'&#127470;&#127480; Includes official holiday: ')+'<strong>'+unique.join(', ')+'</strong>';
    }
    info.style.display='block';info.style.background='rgba(77,166,255,0.08)';info.style.color='#4da6ff';info.innerHTML=msg;
  }
  function toggleNotifs(){var p=document.getElementById('notifPanel');p.style.display=p.style.display==='none'?'block':'none';}
  async function markNotifsRead(){
    try{await fetch('/api/notifications/read',{method:'POST'});location.reload();}catch(e){}
  }
  async function cancelLeave(id){
    if(!confirm(wfdLang==='ar'?'&#1607;&#1604; &#1578;&#1585;&#1610;&#1583; &#1573;&#1604;&#1594;&#1575;&#1569; &#1607;&#1584;&#1575; &#1575;&#1604;&#1591;&#1604;&#1576;&#1567;':'Cancel this leave request?'))return;
    try{var r=await fetch('/api/leave/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id})});var d=await r.json();
      if(d.success){location.reload();}else{alert(d.message);}}catch(e){alert('Error');}
  }
  async function submitLeave(){
    var type=document.getElementById('leaveType').value;
    var start=getDropDateStr('s');
    var end=getDropDateStr('e');
    var reason=document.getElementById('reason').value.trim();
    var msg=document.getElementById('reqMsg');
    msg.style.display='none';
    var today=new Date();today.setHours(0,0,0,0);
    if(getDropDate('s')<today){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Start date has already passed! Choose a future date.';return;}
    if(getDropDate('e')<getDropDate('s')){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='End date must be after start date.';return;}
    try{
      var r=await fetch('/api/leave/request',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:type,start_date:start,end_date:end,reason:reason})});
      var d=await r.json();
      if(d.success){msg.style.display='block';msg.style.background='rgba(40,167,69,0.1)';msg.style.color='#4ade80';msg.textContent='Leave request submitted! Waiting for HR approval.';
        setTimeout(function(){location.reload();},1500);}
      else{msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent=d.message;}
    }catch(e){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Network error.';}
  }
  async function getAiSuggestions(){
    var box=document.getElementById('aiSuggestBox');
    box.style.display='block';box.innerHTML='<span style="color:#a78bfa;">&#129302; Loading AI suggestions...</span>';
    try{
      var s=getDropDateStr('s'),e=getDropDateStr('e');
      var r=await fetch('/api/ai/smart-suggest?start='+s+'&end='+e+'&lang='+wfdLang);
      var d=await r.json();
      if(d.success){box.innerHTML=d.suggestions;}
      else{box.innerHTML='<span style="color:#ff6b7a;">'+d.message+'</span>';}
    }catch(x){box.innerHTML='<span style="color:#ff6b7a;">Error loading suggestions.</span>';}
  }
  async function checkConflicts(){
    var box=document.getElementById('conflictBox');
    box.style.display='block';box.innerHTML='<span style="color:#4da6ff;">&#128269; Checking conflicts...</span>';
    try{
      var s=getDropDateStr('s'),e=getDropDateStr('e');
      var r=await fetch('/api/ai/conflict-check?start='+s+'&end='+e+'&dept=${encodeURIComponent(user.department)}&lang='+wfdLang);
      var d=await r.json();
      if(d.hasConflict){box.style.background='rgba(255,193,7,0.1)';box.style.border='1px solid rgba(255,193,7,0.3)';box.innerHTML=d.message;}
      else{box.style.background='rgba(40,167,69,0.1)';box.style.border='1px solid rgba(40,167,69,0.3)';box.innerHTML='&#9989; '+d.message;}
    }catch(x){box.innerHTML='<span style="color:#ff6b7a;">Error checking conflicts.</span>';}
  }
  </script></body></html>`);
});

// ── PROFILE PAGE ───────────────────────────────────────────
app.get('/profile', requireAuth, (req, res) => {
  const user = dbGet('SELECT * FROM users WHERE id=?', [req.session.user.id]);
  if (!user) { req.session.destroy(); return res.redirect('/'); }
  res.send(`${pageHead('Profile')}
  <body>
  <script>if(localStorage.getItem('wfd_dark')!=='true')document.body.classList.add('light-mode');</script>
  <div class="header">
    <h1>&#128100; <span data-en="My Profile" data-ar="&#1605;&#1604;&#1601;&#1610;">My Profile</span></h1>
    <div class="nav">
      <a href="/dashboard" data-en="Dashboard" data-ar="&#1604;&#1608;&#1581;&#1577; &#1575;&#1604;&#1578;&#1581;&#1603;&#1605;">Dashboard</a>
      ${langToggleBtn()} ${darkToggleBtn()}
      <a href="/logout" style="background:rgba(220,53,69,0.15);color:#ff6b7a;border-color:rgba(220,53,69,0.3);" data-en="Logout" data-ar="&#1582;&#1585;&#1608;&#1580;">Logout</a>
    </div>
  </div>
  ${accessibilityHTML()}${accessibilityJS()}
  <div class="container" style="max-width:500px;">
    <div class="card">
      <h2 style="margin-bottom:16px;font-size:16px;" data-en="Update Profile" data-ar="&#1578;&#1581;&#1583;&#1610;&#1579; &#1575;&#1604;&#1605;&#1604;&#1601;">&#128221; Update Profile</h2>
      <div id="profMsg" style="display:none;padding:10px;border-radius:8px;font-size:13px;margin-bottom:14px;"></div>
      <div style="margin-bottom:14px;"><label class="label" data-en="Full Name" data-ar="&#1575;&#1604;&#1575;&#1587;&#1605;">Full Name</label><input id="profName" class="input" value="${escapeHtml(user.full_name)}"></div>
      <div style="margin-bottom:14px;"><label class="label" data-en="Email" data-ar="&#1575;&#1604;&#1576;&#1585;&#1610;&#1583;">Email</label><input class="input" value="${escapeHtml(user.email)}" disabled style="opacity:0.6;"></div>
      <div style="margin-bottom:14px;"><label class="label" data-en="Department" data-ar="&#1575;&#1604;&#1602;&#1587;&#1605;">Department</label><input class="input" value="${escapeHtml(user.department)}" disabled style="opacity:0.6;"></div>
      <button onclick="updateProfile()" class="btn" style="width:100%;" data-en="Save Changes" data-ar="&#1581;&#1601;&#1592; &#1575;&#1604;&#1578;&#1594;&#1610;&#1610;&#1585;&#1575;&#1578;">Save Changes</button>
    </div>
    <div class="card">
      <h2 style="margin-bottom:16px;font-size:16px;" data-en="Change Password" data-ar="&#1578;&#1594;&#1610;&#1610;&#1585; &#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585;">&#128274; Change Password</h2>
      <div id="passMsg" style="display:none;padding:10px;border-radius:8px;font-size:13px;margin-bottom:14px;"></div>
      <div style="margin-bottom:14px;"><label class="label" data-en="Current Password" data-ar="&#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585; &#1575;&#1604;&#1581;&#1575;&#1604;&#1610;&#1577;">Current Password</label><input type="password" id="curPass" class="input"></div>
      <div style="margin-bottom:14px;"><label class="label" data-en="New Password" data-ar="&#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585; &#1575;&#1604;&#1580;&#1583;&#1610;&#1583;&#1577;">New Password</label><input type="password" id="newPass" class="input" placeholder="Min 8 characters"></div>
      <button onclick="changePassword()" class="btn" style="width:100%;background:linear-gradient(135deg,#dc3545,#ff6b7a);" data-en="Change Password" data-ar="&#1578;&#1594;&#1610;&#1610;&#1585; &#1603;&#1604;&#1605;&#1577; &#1575;&#1604;&#1605;&#1585;&#1608;&#1585;">Change Password</button>
    </div>
  </div>
  <div class="footer">&copy; ${new Date().getFullYear()} Watan First Digital.</div>
  <script>
  async function updateProfile(){
    var name=document.getElementById('profName').value.trim(),msg=document.getElementById('profMsg');
    msg.style.display='none';if(!name){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Name is required.';return;}
    try{var r=await fetch('/api/profile/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:name})});var d=await r.json();
      if(d.success){msg.style.display='block';msg.style.background='rgba(40,167,69,0.1)';msg.style.color='#4ade80';msg.textContent='Profile updated!';}
      else{msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent=d.message;}}catch(e){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Error.';}
  }
  async function changePassword(){
    var cur=document.getElementById('curPass').value,np=document.getElementById('newPass').value,msg=document.getElementById('passMsg');
    msg.style.display='none';if(!cur||!np){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Fill both fields.';return;}
    if(np.length<8){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='New password min 8 characters.';return;}
    try{var r=await fetch('/api/profile/password',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({current:cur,newpass:np})});var d=await r.json();
      if(d.success){msg.style.display='block';msg.style.background='rgba(40,167,69,0.1)';msg.style.color='#4ade80';msg.textContent='Password changed!';document.getElementById('curPass').value='';document.getElementById('newPass').value='';}
      else{msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent=d.message;}}catch(e){msg.style.display='block';msg.style.background='rgba(220,53,69,0.1)';msg.style.color='#ff6b7a';msg.textContent='Error.';}
  }
  </script></body></html>`);
});

// ── PROFILE API ────────────────────────────────────────────
app.post('/api/profile/update', requireAuth, (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({success:false,message:'Name is required.'});
    dbRun('UPDATE users SET full_name=? WHERE id=?', [name.trim(), req.session.user.id]);
    cloudUpdate('lv_users', req.session.user.id, {full_name: name.trim()});
    req.session.user.name = name.trim();
    res.json({success:true});
  } catch(e) { res.status(500).json({success:false,message:'Error.'}); }
});

app.post('/api/profile/password', requireAuth, (req, res) => {
  try {
    const { current, newpass } = req.body;
    if (!current||!newpass) return res.status(400).json({success:false,message:'Both fields required.'});
    if (newpass.length < 8) return res.status(400).json({success:false,message:'Min 8 characters.'});
    const user = dbGet('SELECT * FROM users WHERE id=?', [req.session.user.id]);
    if (!user || !bcrypt.compareSync(current, user.password_hash)) return res.status(401).json({success:false,message:'Current password is incorrect.'});
    const hash = bcrypt.hashSync(newpass, 10);
    dbRun('UPDATE users SET password_hash=? WHERE id=?', [hash, user.id]);
    cloudUpdate('lv_users', user.id, {password_hash: hash});
    res.json({success:true});
  } catch(e) { res.status(500).json({success:false,message:'Error.'}); }
});

// ── NOTIFICATION API ───────────────────────────────────────
app.post('/api/notifications/read', requireAuth, (req, res) => {
  try {
    dbRun('UPDATE notifications SET is_read=1 WHERE user_id=?', [req.session.user.id]);
    if (supabase) { supabase.from('lv_notifications').update({is_read:1}).eq('user_id', req.session.user.id).then(()=>{}).catch(()=>{}); }
    res.json({success:true});
  } catch(e) { res.status(500).json({success:false,message:'Error.'}); }
});

// ── CANCEL LEAVE API ───────────────────────────────────────
app.post('/api/leave/cancel', requireAuth, (req, res) => {
  try {
    const { id } = req.body;
    const leave = dbGet('SELECT * FROM leave_requests WHERE id=? AND user_id=?', [id, req.session.user.id]);
    if (!leave) return res.status(404).json({success:false,message:'Request not found.'});
    if (leave.status !== 'Pending') return res.status(400).json({success:false,message:'Can only cancel pending requests.'});
    dbRun('UPDATE leave_requests SET status=? WHERE id=?', ['Cancelled', id]);
    cloudUpdate('lv_requests', id, {status:'Cancelled'});
    console.log('[LEAVE] Cancelled by employee:', leave.user_name, leave.type, leave.days, 'days');
    res.json({success:true});
  } catch(e) { res.status(500).json({success:false,message:'Error.'}); }
});

// ── LEAVE REQUEST API ──────────────────────────────────────
app.post('/api/leave/request', requireAuth, (req, res) => {
  try {
    const { type, start_date, end_date, reason } = req.body;
    if (!type||!start_date||!end_date) return res.status(400).json({success:false,message:'Type and dates required.'});
    const validTypes = ['Vacation','Sick','Personal','Emergency'];
    if (!validTypes.includes(type)) return res.status(400).json({success:false,message:'Invalid leave type.'});

    const start = new Date(start_date), end = new Date(end_date);
    const today = new Date(); today.setHours(0,0,0,0);
    if (start < today) return res.status(400).json({success:false,message:'Start date has already passed.'});
    if (end < start) return res.status(400).json({success:false,message:'End date must be after start date.'});
    const days = Math.ceil((end - start) / (1000*60*60*24)) + 1;
    if (days > 30) return res.status(400).json({success:false,message:'Maximum 30 days per request.'});

    const user = dbGet('SELECT * FROM users WHERE id=?', [req.session.user.id]);
    if (!user) return res.status(401).json({success:false,message:'User not found.'});

    // Check balance
    const balanceMap = { Vacation: user.leave_vacation - user.used_vacation, Sick: user.leave_sick - user.used_sick, Personal: user.leave_personal - user.used_personal, Emergency: user.leave_emergency - user.used_emergency };
    if (days > balanceMap[type]) return res.status(400).json({success:false,message:'Not enough ' + type + ' days. You have ' + balanceMap[type] + ' remaining.'});

    const id = uuidv4();
    const createdAt = new Date().toISOString();
    dbRun('INSERT INTO leave_requests (id,user_id,user_name,department,type,start_date,end_date,days,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)', [id, user.id, user.full_name, user.department, type, start_date, end_date, days, reason||null, createdAt]);
    cloudInsert('lv_requests', {id, user_id:user.id, user_name:user.full_name, department:user.department, type, start_date, end_date, days, reason:reason||null, status:'Pending', created_at:createdAt});
    console.log('[LEAVE] New request:', user.full_name, type, days, 'days');

    // Notify HR by email
    const hrAdmin = dbGet('SELECT email FROM users WHERE is_admin=1');
    if (hrAdmin) {
      const adminEmail = process.env.ADMIN_EMAIL || hrAdmin.email;
      sendBrevoEmail(adminEmail, 'New Leave Request - ' + user.full_name,
        '<div style="font-family:Arial;max-width:500px;margin:0 auto;padding:30px;text-align:center;"><h2 style="color:#2563eb;">New Leave Request</h2><p style="font-size:16px;"><strong>' + escapeHtml(user.full_name) + '</strong> requested <strong>' + days + ' days</strong> of <strong>' + type + '</strong> leave.</p><p>From: ' + start_date + ' to ' + end_date + '</p>' + (reason ? '<p>Reason: ' + escapeHtml(reason) + '</p>' : '') + '<p style="margin-top:20px;color:#666;">Log in to the HR Dashboard to approve or reject.</p></div>');
    }

    res.json({success:true});
  } catch(e) { console.error('[ERROR] Leave request:', e.message); res.status(500).json({success:false,message:'Server error.'}); }
});

// ── HR DASHBOARD ───────────────────────────────────────────
app.get('/admin/dashboard', requireAdmin, (req, res) => {
  const allLeaves = dbAll('SELECT * FROM leave_requests ORDER BY created_at DESC');
  const pendingCount = allLeaves.filter(l => l.status === 'Pending').length;
  const approvedCount = allLeaves.filter(l => l.status === 'Approved').length;
  const rejectedCount = allLeaves.filter(l => l.status === 'Rejected').length;
  const employees = dbAll('SELECT * FROM users WHERE is_admin=0 ORDER BY full_name');

  const leaveRows = allLeaves.map(l => {
    const sc = l.status==='Approved'?'badge-approved':l.status==='Rejected'?'badge-rejected':l.status==='Revoked'?'badge-rejected':'badge-pending';
    const typeEmoji = l.type==='Vacation'?'&#127958;':l.type==='Sick'?'&#129298;':l.type==='Personal'?'&#128100;':'&#128680;';
    var actionCell = '';
    if (l.status === 'Pending') {
      actionCell = '<button onclick="decidLeave(\'' + l.id + '\',\'approve\')" class="btn btn-success" style="padding:4px 12px;font-size:11px;margin:2px;">Approve</button><button onclick="decidLeave(\'' + l.id + '\',\'reject\')" class="btn btn-danger" style="padding:4px 12px;font-size:11px;margin:2px;">Reject</button>';
    } else if (l.status === 'Approved' && l.reviewed_at) {
      var hoursSince = (Date.now() - new Date(l.reviewed_at).getTime()) / (1000*60*60);
      if (hoursSince <= 24) {
        var hoursLeft = Math.ceil(24 - hoursSince);
        actionCell = '<button onclick="decidLeave(\'' + l.id + '\',\'revoke\')" class="btn btn-danger" style="padding:4px 12px;font-size:11px;margin:2px;">Revoke</button><div style="font-size:10px;color:#ffc107;margin-top:3px;">' + hoursLeft + 'h left</div>';
      } else {
        actionCell = '<span style="font-size:11px;color:#28a745;">Final</span>';
      }
    } else {
      actionCell = '<span style="font-size:11px;color:#a0b4cc;">' + l.status + '</span>';
    }
    return '<tr>' +
      '<td style="font-weight:600;">' + escapeHtml(l.user_name) + '</td>' +
      '<td style="font-size:12px;color:#a0b4cc;">' + escapeHtml(l.department) + '</td>' +
      '<td>' + typeEmoji + ' ' + escapeHtml(l.type) + '</td>' +
      '<td style="white-space:nowrap;">' + l.start_date + '</td><td style="white-space:nowrap;">' + l.end_date + '</td><td style="text-align:center;">' + l.days + '</td>' +
      '<td style="font-size:12px;">' + escapeHtml(l.reason||'—') + '</td>' +
      '<td><span class="badge ' + sc + '">' + l.status + '</span></td>' +
      '<td style="text-align:center;white-space:nowrap;">' + actionCell + '</td>' +
    '</tr>';
  }).join('');

  // Calendar data - approved leaves for current month
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().split('T')[0];
  const monthEnd = new Date(now.getFullYear(), now.getMonth()+1, 0).toISOString().split('T')[0];
  const monthLeaves = allLeaves.filter(l => l.status === 'Approved' && l.start_date <= monthEnd && l.end_date >= monthStart);

  const empBalanceRows = employees.map(e => {
    return '<tr>' +
      '<td style="font-weight:600;">' + escapeHtml(e.full_name) + '</td>' +
      '<td>' + escapeHtml(e.department) + '</td>' +
      '<td style="text-align:center;">' + (e.leave_vacation - e.used_vacation) + '/' + e.leave_vacation + '</td>' +
      '<td style="text-align:center;">' + (e.leave_sick - e.used_sick) + '/' + e.leave_sick + '</td>' +
      '<td style="text-align:center;">' + (e.leave_personal - e.used_personal) + '/' + e.leave_personal + '</td>' +
      '<td style="text-align:center;">' + (e.leave_emergency - e.used_emergency) + '/' + e.leave_emergency + '</td>' +
      '<td style="text-align:center;"><button data-uid="' + e.id + '" data-name="' + escapeHtml(e.full_name) + '" data-v="' + e.leave_vacation + '" data-s="' + e.leave_sick + '" data-p="' + e.leave_personal + '" data-em="' + e.leave_emergency + '" onclick="editBalance(this)" class="btn btn-outline" style="padding:3px 10px;font-size:10px;">Edit</button></td>' +
    '</tr>';
  }).join('');

  // Charts data
  const deptCounts = {};
  const typeCounts = { Vacation:0, Sick:0, Personal:0, Emergency:0 };
  allLeaves.forEach(l => { deptCounts[l.department] = (deptCounts[l.department]||0) + 1; if(typeCounts[l.type] !== undefined) typeCounts[l.type]++; });
  const maxDeptCount = Math.max(1, ...Object.values(deptCounts));
  const totalTypeCount = Math.max(1, Object.values(typeCounts).reduce((a,b)=>a+b,0));
  const deptBarHtml = Object.entries(deptCounts).map(([dept,count]) =>
    '<div style="margin-bottom:6px;"><div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:2px;"><span>' + escapeHtml(dept) + '</span><span>' + count + '</span></div><div style="background:rgba(77,166,255,0.15);border-radius:4px;height:18px;"><div style="background:linear-gradient(90deg,#2563eb,#4da6ff);height:100%;border-radius:4px;width:' + Math.round(count/maxDeptCount*100) + '%;"></div></div></div>'
  ).join('');
  const typeColors = {Vacation:'#4da6ff',Sick:'#ffc107',Personal:'#28a745',Emergency:'#dc3545'};
  const typePieHtml = Object.entries(typeCounts).map(([type,count]) =>
    '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;"><div style="width:12px;height:12px;border-radius:50%;background:' + typeColors[type] + ';"></div><span style="font-size:12px;flex:1;">' + type + '</span><span style="font-size:12px;font-weight:600;">' + count + ' (' + Math.round(count/totalTypeCount*100) + '%)</span><div style="flex:2;background:rgba(77,166,255,0.1);border-radius:4px;height:14px;"><div style="background:' + typeColors[type] + ';height:100%;border-radius:4px;width:' + Math.round(count/totalTypeCount*100) + '%;"></div></div></div>'
  ).join('');

  // Calendar data
  const calYear = now.getFullYear(), calMonth = now.getMonth();
  const calDaysInMonth = new Date(calYear, calMonth+1, 0).getDate();
  const calFirstDay = new Date(calYear, calMonth, 1).getDay();
  const calMonthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  let calCells = '';
  for (let i = 0; i < calFirstDay; i++) calCells += '<div></div>';
  for (let d = 1; d <= calDaysInMonth; d++) {
    const dateStr = calYear + '-' + String(calMonth+1).padStart(2,'0') + '-' + String(d).padStart(2,'0');
    const dayLeaves = allLeaves.filter(l => (l.status==='Approved') && l.start_date <= dateStr && l.end_date >= dateStr);
    const isToday = d === now.getDate();
    let cellStyle = 'padding:4px;border-radius:6px;font-size:11px;text-align:center;min-height:32px;';
    if (isToday) cellStyle += 'border:2px solid #4da6ff;';
    if (dayLeaves.length > 0) cellStyle += 'background:rgba(220,53,69,0.15);';
    const names = dayLeaves.map(l => l.user_name.split(' ')[0]).join(', ');
    calCells += '<div style="' + cellStyle + '"><div style="font-weight:600;">' + d + '</div>' + (names ? '<div style="font-size:9px;color:#ff6b7a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapeHtml(dayLeaves.map(l=>l.user_name).join(', ')) + '">' + escapeHtml(names) + '</div>' : '') + '</div>';
  }

  var monthOffHtml = '';
  if (monthLeaves.length > 0) {
    monthOffHtml = '<div class="card" style="border-left:4px solid #28a745;">' +
      '<h2 style="margin-bottom:12px;font-size:16px;" data-en="Who is Off This Month" data-ar="&#1605;&#1606; &#1601;&#1610; &#1573;&#1580;&#1575;&#1586;&#1577; &#1607;&#1584;&#1575; &#1575;&#1604;&#1588;&#1607;&#1585;">&#128197; Who is Off This Month</h2>' +
      '<div style="display:flex;flex-wrap:wrap;gap:8px;">' +
      monthLeaves.map(l => '<div style="padding:8px 14px;background:rgba(40,167,69,0.1);border:1px solid rgba(40,167,69,0.2);border-radius:8px;font-size:13px;"><strong>' + escapeHtml(l.user_name) + '</strong> &mdash; ' + l.type + ' (' + l.start_date + ' &rarr; ' + l.end_date + ')</div>').join('') +
      '</div></div>';
  }

  res.send(`${pageHead('HR Dashboard')}
  <body>
  <script>if(localStorage.getItem('wfd_dark')!=='true')document.body.classList.add('light-mode');</script>
  <div class="header">
    <h1 data-en="Leave System - HR Dashboard" data-ar="&#1606;&#1592;&#1575;&#1605; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578; - &#1604;&#1608;&#1581;&#1577; &#1575;&#1604;&#1578;&#1581;&#1603;&#1605;">&#127958; Leave System &mdash; <span>HR Dashboard</span></h1>
    <div class="nav">
      <a href="https://watan-feedback.onrender.com" target="_blank" style="background:rgba(40,167,69,0.12);border-color:rgba(40,167,69,0.3);color:#4ade80;" data-en="&#128172; Feedback System" data-ar="&#128172; &#1606;&#1592;&#1575;&#1605; &#1575;&#1604;&#1578;&#1602;&#1610;&#1610;&#1605;">&#128172; Feedback System</a>
      ${langToggleBtn()} ${darkToggleBtn()}
      <a href="/admin/logout" style="background:rgba(220,53,69,0.15);color:#ff6b7a;border-color:rgba(220,53,69,0.3);" data-en="Logout" data-ar="&#1582;&#1585;&#1608;&#1580;">Logout</a>
    </div>
  </div>
  ${accessibilityHTML()}${accessibilityJS()}
  <div class="container">
    <!-- Stats -->
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:20px;">
      <div class="stat-card"><div class="stat-num">${allLeaves.length}</div><div class="stat-label" data-en="Total Requests" data-ar="&#1573;&#1580;&#1605;&#1575;&#1604;&#1610; &#1575;&#1604;&#1591;&#1604;&#1576;&#1575;&#1578;">Total Requests</div></div>
      <div class="stat-card" style="border-left:3px solid #ffc107;"><div class="stat-num" style="color:#ffc107;">${pendingCount}</div><div class="stat-label" data-en="Pending" data-ar="&#1602;&#1610;&#1583; &#1575;&#1604;&#1575;&#1606;&#1578;&#1592;&#1575;&#1585;">Pending</div></div>
      <div class="stat-card" style="border-left:3px solid #28a745;"><div class="stat-num" style="color:#28a745;">${approvedCount}</div><div class="stat-label" data-en="Approved" data-ar="&#1605;&#1608;&#1575;&#1601;&#1602; &#1593;&#1604;&#1610;&#1607;&#1575;">Approved</div></div>
      <div class="stat-card" style="border-left:3px solid #dc3545;"><div class="stat-num" style="color:#dc3545;">${rejectedCount}</div><div class="stat-label" data-en="Rejected" data-ar="&#1605;&#1585;&#1601;&#1608;&#1590;&#1577;">Rejected</div></div>
    </div>

    ${monthOffHtml}

    <!-- All Requests -->
    <div class="card">
      <h2 style="margin-bottom:16px;font-size:16px;" data-en="All Leave Requests" data-ar="&#1580;&#1605;&#1610;&#1593; &#1591;&#1604;&#1576;&#1575;&#1578; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578;">&#128203; All Leave Requests</h2>
      ${allLeaves.length === 0 ? '<p style="text-align:center;color:#a0b4cc;padding:20px;">No leave requests yet.</p>' : `
      <div class="table-wrap">
        <table>
          <thead><tr><th data-en="Employee" data-ar="&#1575;&#1604;&#1605;&#1608;&#1592;&#1601;">Employee</th><th data-en="Dept" data-ar="&#1575;&#1604;&#1602;&#1587;&#1605;">Dept</th><th data-en="Type" data-ar="&#1575;&#1604;&#1606;&#1608;&#1593;">Type</th><th data-en="From" data-ar="&#1605;&#1606;">From</th><th data-en="To" data-ar="&#1573;&#1604;&#1609;">To</th><th data-en="Days" data-ar="&#1571;&#1610;&#1575;&#1605;">Days</th><th data-en="Reason" data-ar="&#1575;&#1604;&#1587;&#1576;&#1576;">Reason</th><th data-en="Status" data-ar="&#1575;&#1604;&#1581;&#1575;&#1604;&#1577;">Status</th><th data-en="Action" data-ar="&#1573;&#1580;&#1585;&#1575;&#1569;">Action</th></tr></thead>
          <tbody>${leaveRows}</tbody>
        </table>
      </div>`}
    </div>

    <!-- Charts -->
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-bottom:20px;">
      <div class="card">
        <h2 style="margin-bottom:12px;font-size:14px;" data-en="Leaves by Department" data-ar="&#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578; &#1581;&#1587;&#1576; &#1575;&#1604;&#1602;&#1587;&#1605;">&#128202; Leaves by Department</h2>
        ${deptBarHtml || '<p style="color:#a0b4cc;font-size:12px;">No data yet.</p>'}
      </div>
      <div class="card">
        <h2 style="margin-bottom:12px;font-size:14px;" data-en="Leave Types" data-ar="&#1571;&#1606;&#1608;&#1575;&#1593; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578;">&#128200; Leave Types</h2>
        ${typePieHtml}
      </div>
    </div>

    <!-- Calendar -->
    <div class="card">
      <h2 style="margin-bottom:12px;font-size:16px;" data-en="Leave Calendar - ${calMonthNames[calMonth]} ${calYear}" data-ar="&#1578;&#1602;&#1608;&#1610;&#1605; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578; - ${calMonthNames[calMonth]} ${calYear}">&#128197; Leave Calendar - ${calMonthNames[calMonth]} ${calYear}</h2>
      <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin-bottom:8px;">
        <div style="text-align:center;font-size:10px;font-weight:600;color:#4da6ff;">Sun</div>
        <div style="text-align:center;font-size:10px;font-weight:600;color:#4da6ff;">Mon</div>
        <div style="text-align:center;font-size:10px;font-weight:600;color:#4da6ff;">Tue</div>
        <div style="text-align:center;font-size:10px;font-weight:600;color:#4da6ff;">Wed</div>
        <div style="text-align:center;font-size:10px;font-weight:600;color:#4da6ff;">Thu</div>
        <div style="text-align:center;font-size:10px;font-weight:600;color:#a0b4cc;">Fri</div>
        <div style="text-align:center;font-size:10px;font-weight:600;color:#a0b4cc;">Sat</div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(7,1fr);gap:4px;">
        ${calCells}
      </div>
      <div style="margin-top:8px;font-size:11px;color:#a0b4cc;"><span style="display:inline-block;width:10px;height:10px;background:rgba(220,53,69,0.15);border-radius:3px;margin-right:4px;"></span> = Employee on leave</div>
    </div>

    <!-- AI Leave Report -->
    <div class="card" style="border-left:4px solid #8b5cf6;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px;">
        <h2 style="font-size:16px;" data-en="AI Leave Report" data-ar="&#1578;&#1602;&#1585;&#1610;&#1585; &#1575;&#1604;&#1573;&#1580;&#1575;&#1586;&#1575;&#1578; &#1575;&#1604;&#1584;&#1603;&#1610;">&#129302; AI Leave Report</h2>
        <div style="display:flex;gap:6px;">
          <button onclick="generateAiReport()" class="btn" style="padding:6px 14px;font-size:12px;background:linear-gradient(135deg,#8b5cf6,#a78bfa);" data-en="&#9889; Generate" data-ar="&#9889; &#1578;&#1608;&#1604;&#1610;&#1583;">&#9889; Generate</button>
          <button onclick="document.getElementById('aiReportBox').style.display=document.getElementById('aiReportBox').style.display==='none'?'block':'none'" class="btn btn-outline" style="padding:6px 14px;font-size:12px;" data-en="&#128065; Show/Hide" data-ar="&#128065; &#1573;&#1592;&#1607;&#1575;&#1585;/&#1573;&#1582;&#1601;&#1575;&#1569;">&#128065; Show/Hide</button>
        </div>
      </div>
      <div id="aiReportBox" style="display:none;padding:14px;background:rgba(139,92,246,0.06);border:1px solid rgba(139,92,246,0.15);border-radius:10px;font-size:13px;line-height:1.7;white-space:pre-wrap;"></div>
    </div>

    <!-- Employee Balances -->
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:8px;">
        <h2 style="font-size:16px;" data-en="Employee Leave Balances" data-ar="&#1571;&#1585;&#1589;&#1583;&#1577; &#1573;&#1580;&#1575;&#1586;&#1575;&#1578; &#1575;&#1604;&#1605;&#1608;&#1592;&#1601;&#1610;&#1606;">&#128101; Employee Leave Balances</h2>
        <a href="/admin/export" target="_blank" class="btn btn-outline" style="padding:6px 14px;font-size:12px;" data-en="&#128196; Export PDF" data-ar="&#128196; &#1578;&#1589;&#1583;&#1610;&#1585; PDF">&#128196; Export PDF</a>
      </div>
      ${employees.length === 0 ? '<p style="text-align:center;color:#a0b4cc;padding:20px;">No employees registered yet.</p>' : `
      <div class="table-wrap">
        <table>
          <thead><tr><th data-en="Employee" data-ar="&#1575;&#1604;&#1605;&#1608;&#1592;&#1601;">Employee</th><th data-en="Dept" data-ar="&#1575;&#1604;&#1602;&#1587;&#1605;">Dept</th><th>&#127958; Vacation</th><th>&#129298; Sick</th><th>&#128100; Personal</th><th>&#128680; Emergency</th><th data-en="Edit" data-ar="&#1578;&#1593;&#1583;&#1610;&#1604;">Edit</th></tr></thead>
          <tbody>${empBalanceRows}</tbody>
        </table>
      </div>`}
    </div>
  </div>
  <div class="footer">&copy; ${new Date().getFullYear()} Watan First Digital.</div>
  <script>
  async function decidLeave(id,action){
    var promptMsg=action==='approve'?'Any comment? (optional)':action==='revoke'?'Reason for revoking this leave:':'Reason for rejection (optional):';
    var comment=prompt(promptMsg);
    if(action==='revoke'&&!confirm('Are you sure you want to revoke this approved leave?'))return;
    try{
      var r=await fetch('/api/leave/decide',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id,action:action,comment:comment||''})});
      var d=await r.json();
      if(d.success){location.reload();}
      else{alert(d.message||'Error');}
    }catch(e){alert('Network error.');}
  }
  function editBalance(btn){
    var id=btn.getAttribute('data-uid'),name=btn.getAttribute('data-name');
    var v=btn.getAttribute('data-v'),s=btn.getAttribute('data-s'),p=btn.getAttribute('data-p'),em=btn.getAttribute('data-em');
    var old=document.getElementById('editModal');if(old)old.remove();
    var modal=document.createElement('div');modal.id='editModal';
    modal.style.cssText='position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.6);z-index:999;display:flex;align-items:center;justify-content:center;';
    var inner=document.createElement('div');inner.className='card';inner.style.cssText='max-width:400px;width:90%;margin:0;';
    inner.innerHTML='<h3 style="margin-bottom:14px;">Edit Balance: '+name+'</h3><div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;"><div><label class="label">Vacation</label><input type="number" id="ebV" class="input" value="'+v+'"></div><div><label class="label">Sick</label><input type="number" id="ebS" class="input" value="'+s+'"></div><div><label class="label">Personal</label><input type="number" id="ebP" class="input" value="'+p+'"></div><div><label class="label">Emergency</label><input type="number" id="ebE" class="input" value="'+em+'"></div></div><div style="display:flex;gap:8px;margin-top:14px;" id="ebBtns"></div>';
    modal.appendChild(inner);document.body.appendChild(modal);
    var btns=document.getElementById('ebBtns');
    var saveBtn=document.createElement('button');saveBtn.className='btn btn-success';saveBtn.style.flex='1';saveBtn.textContent='Save';
    saveBtn.onclick=function(){saveBalance(id);};
    var cancelBtn=document.createElement('button');cancelBtn.className='btn btn-outline';cancelBtn.style.flex='1';cancelBtn.textContent='Cancel';
    cancelBtn.onclick=function(){modal.remove();};
    btns.appendChild(saveBtn);btns.appendChild(cancelBtn);
  }
  async function saveBalance(id){
    var v=document.getElementById('ebV').value,s=document.getElementById('ebS').value,p=document.getElementById('ebP').value,e=document.getElementById('ebE').value;
    try{var r=await fetch('/api/admin/update-balance',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:id,vacation:parseInt(v),sick:parseInt(s),personal:parseInt(p),emergency:parseInt(e)})});
      var d=await r.json();if(d.success){location.reload();}else{alert(d.message);}}catch(x){alert('Error');}
  }
  async function generateAiReport(){
    var box=document.getElementById('aiReportBox');
    box.style.display='block';box.innerHTML='<span style="color:#a78bfa;">&#129302; Generating AI report... please wait...</span>';
    try{
      var r=await fetch('/api/ai/leave-report?lang='+wfdLang);
      var d=await r.json();
      if(d.success){box.innerHTML=d.report;}
      else{box.innerHTML='<span style="color:#ff6b7a;">'+d.message+'</span>';}
    }catch(x){box.innerHTML='<span style="color:#ff6b7a;">Error generating report.</span>';}
  }
  </script></body></html>`);
});

// ── LEAVE DECISION API ─────────────────────────────────────
app.post('/api/leave/decide', requireAdmin, async (req, res) => {
  try {
    const { id, action, comment } = req.body;
    if (!id||!action) return res.status(400).json({success:false,message:'Invalid request.'});
    if (!['approve','reject','revoke'].includes(action)) return res.status(400).json({success:false,message:'Invalid action.'});

    const leave = dbGet('SELECT * FROM leave_requests WHERE id=?', [id]);
    if (!leave) return res.status(404).json({success:false,message:'Request not found.'});

    // Handle revoke (approved → revoked within 24 hours)
    if (action === 'revoke') {
      if (leave.status !== 'Approved') return res.status(400).json({success:false,message:'Can only revoke approved requests.'});
      const reviewedAt = new Date(leave.reviewed_at);
      const hoursSince = (Date.now() - reviewedAt.getTime()) / (1000*60*60);
      if (hoursSince > 24) return res.status(400).json({success:false,message:'Cannot revoke after 24 hours.'});

      dbRun('UPDATE leave_requests SET status=?, review_comment=?, reviewed_at=datetime("now") WHERE id=?', ['Revoked', (comment ? comment : 'Revoked by HR within 24h'), id]);
      cloudUpdate('lv_requests', id, {status:'Revoked', review_comment: comment||'Revoked by HR within 24h', reviewed_at:new Date().toISOString()});

      // Restore leave balance
      const fieldMap = { Vacation: 'used_vacation', Sick: 'used_sick', Personal: 'used_personal', Emergency: 'used_emergency' };
      const field = fieldMap[leave.type];
      if (field) {
        const usr = dbGet('SELECT * FROM users WHERE id=?', [leave.user_id]);
        if (usr) {
          const newVal = Math.max(0, usr[field] - leave.days);
          dbRun('UPDATE users SET ' + field + '=? WHERE id=?', [newVal, leave.user_id]);
          cloudUpdate('lv_users', leave.user_id, {[field]: newVal});
        }
      }

      // Email employee about revocation
      const revokeUser = dbGet('SELECT * FROM users WHERE id=?', [leave.user_id]);
      if (revokeUser) {
        sendBrevoEmail(revokeUser.email, 'Leave Revoked - Watan First Digital',
          '<div style="font-family:Arial;max-width:500px;margin:0 auto;padding:30px;text-align:center;">' +
          '<h2 style="color:#dc3545;">&#9888; Leave Revoked</h2>' +
          '<p>Your previously approved <strong>' + leave.type + '</strong> leave (' + leave.start_date + ' to ' + leave.end_date + ', ' + leave.days + ' days) has been <strong>revoked</strong> by HR.</p>' +
          (comment ? '<p style="background:#fff3cd;padding:12px;border-radius:8px;margin-top:16px;"><strong>Reason:</strong> ' + escapeHtml(comment) + '</p>' : '') +
          '<p style="margin-top:16px;color:#666;">Your leave balance has been restored. Please contact HR for more details.</p></div>');
      }

      addNotification(leave.user_id, 'Your ' + leave.type + ' leave (' + leave.start_date + ' to ' + leave.end_date + ') has been REVOKED by HR.' + (comment ? ' Reason: ' + comment : ''));
      console.log('[LEAVE] Revoked:', leave.user_name, leave.type, leave.days, 'days');
      return res.json({success:true});
    }

    if (leave.status !== 'Pending') return res.status(400).json({success:false,message:'Already ' + leave.status + '.'});

    const newStatus = action === 'approve' ? 'Approved' : 'Rejected';
    const reviewedAt = new Date().toISOString();
    dbRun('UPDATE leave_requests SET status=?, reviewed_by=?, review_comment=?, reviewed_at=? WHERE id=?', [newStatus, req.session.admin.name, comment||null, reviewedAt, id]);
    cloudUpdate('lv_requests', id, {status:newStatus, reviewed_by:req.session.admin.name, review_comment:comment||null, reviewed_at:reviewedAt});

    // Update leave balance if approved
    if (action === 'approve') {
      const fieldMap = { Vacation: 'used_vacation', Sick: 'used_sick', Personal: 'used_personal', Emergency: 'used_emergency' };
      const field = fieldMap[leave.type];
      if (field) {
        const user = dbGet('SELECT * FROM users WHERE id=?', [leave.user_id]);
        if (user) {
          const newVal = user[field] + leave.days;
          dbRun('UPDATE users SET ' + field + '=? WHERE id=?', [newVal, leave.user_id]);
          cloudUpdate('lv_users', leave.user_id, {[field]: newVal});
        }
      }
    }

    // Email the employee
    const empUser = dbGet('SELECT * FROM users WHERE id=?', [leave.user_id]);
    if (empUser) {
      const color = action === 'approve' ? '#28a745' : '#dc3545';
      const revokeNotice = action === 'approve' ? '<p style="background:#fff3cd;padding:10px;border-radius:8px;margin-top:16px;font-size:12px;color:#856404;"><strong>Note:</strong> HR may revoke this approval within 24 hours if business needs require it.</p>' : '';
      sendBrevoEmail(empUser.email, (action==='approve'?'Approved':'Rejected') + ' - Leave Request - Watan First Digital',
        '<div style="font-family:Arial;max-width:500px;margin:0 auto;padding:30px;text-align:center;">' +
          '<h2 style="color:' + color + ';">Leave ' + newStatus + '</h2>' +
          '<p>Your <strong>' + leave.type + '</strong> leave request (' + leave.start_date + ' to ' + leave.end_date + ', ' + leave.days + ' days) has been <strong>' + newStatus.toLowerCase() + '</strong>.</p>' +
          (comment ? '<p style="background:#f0f6ff;padding:12px;border-radius:8px;margin-top:16px;"><strong>HR Comment:</strong> ' + escapeHtml(comment) + '</p>' : '') +
          revokeNotice +
        '</div>');
    }

    addNotification(leave.user_id, 'Your ' + leave.type + ' leave (' + leave.start_date + ' to ' + leave.end_date + ') has been ' + newStatus + '.' + (comment ? ' Comment: ' + comment : ''));
    console.log('[LEAVE]', newStatus, ':', leave.user_name, leave.type, leave.days, 'days');
    res.json({success:true});
  } catch(e) { console.error('[ERROR] Leave decide:', e.message); res.status(500).json({success:false,message:'Server error.'}); }
});

// ── AI HELPER ──────────────────────────────────────────────
const aiCache = {};
async function callGemini(prompt, cacheKey) {
  if (!GEMINI_API_KEY) return null;
  if (cacheKey && aiCache[cacheKey] && (Date.now() - aiCache[cacheKey].time < 5*60*1000)) return aiCache[cacheKey].text;
  const models = ['gemini-3.5-flash-lite','gemini-3.8-flash'];
  for (const model of models) {
    try {
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent?key=' + GEMINI_API_KEY, {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{maxOutputTokens:1500,temperature:0.7}})
      });
      if (!r.ok) continue;
      const d = await r.json();
      const text = d?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text) { if (cacheKey) aiCache[cacheKey] = {text, time:Date.now()}; return text; }
    } catch(e) { console.error('[AI] Error:', model, e.message); }
  }
  return null;
}

// ── AI ENDPOINTS ───────────────────────────────────────────

// AI 1: Leave Report for HR
app.get('/api/ai/leave-report', requireAdmin, async (req, res) => {
  try {
    const allLeaves = dbAll('SELECT * FROM leave_requests ORDER BY created_at DESC');
    const employees = dbAll('SELECT * FROM users WHERE is_admin=0');
    if (allLeaves.length === 0) return res.json({success:true,report:'No leave data to analyze yet.'});

    const summary = allLeaves.map(l => l.user_name + '|' + l.department + '|' + l.type + '|' + l.start_date + '|' + l.end_date + '|' + l.days + '|' + l.status).join('\n');
    const empSummary = employees.map(e => e.full_name + '|' + e.department + '|V:' + (e.leave_vacation-e.used_vacation) + '/' + e.leave_vacation + '|S:' + (e.leave_sick-e.used_sick) + '/' + e.leave_sick).join('\n');

    const lang = req.query.lang || 'en';
    const prompt = lang === 'ar' ?
      'أنت محلل موارد بشرية. حلل بيانات الإجازات التالية وقدم تقريراً مختصراً باللغة العربية مع إيموجي:\n\n📊 ملخص عام\n📈 الاتجاهات والأنماط\n⚠️ تنبيهات ومخاطر\n💡 توصيات\n\nبيانات الإجازات:\n' + summary + '\n\nبيانات الموظفين:\n' + empSummary :
      'You are an HR analyst. Analyze this leave data and provide a detailed report with emoji:\n\n📊 Overview Summary\n📈 Trends & Patterns\n⚠️ Alerts & Risks\n💡 Recommendations\n\nLeave data (name|dept|type|start|end|days|status):\n' + summary + '\n\nEmployee data (name|dept|vacation|sick):\n' + empSummary;

    const report = await callGemini(prompt, 'report_' + lang + '_' + allLeaves.length);
    if (!report) return res.status(503).json({success:false,message:'AI is temporarily unavailable.'});
    res.json({success:true, report});
  } catch(e) { console.error('[AI] Report error:', e.message); res.status(500).json({success:false,message:'Error generating report.'}); }
});

// AI 2: Smart Suggestions for Employee
app.get('/api/ai/smart-suggest', requireAuth, async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({success:false,message:'Dates required.'});
    const user = dbGet('SELECT * FROM users WHERE id=?', [req.session.user.id]);
    if (!user) return res.status(401).json({success:false,message:'User not found.'});

    const balances = 'Vacation:' + (user.leave_vacation-user.used_vacation) + ' Sick:' + (user.leave_sick-user.used_sick) + ' Personal:' + (user.leave_personal-user.used_personal) + ' Emergency:' + (user.leave_emergency-user.used_emergency);

    const lang = req.query.lang || 'en';
    const prompt = lang === 'ar' ?
      'أنت مساعد ذكي للإجازات. الموظف يريد إجازة من ' + start + ' إلى ' + end + '.\nأرصدته: ' + balances + '\nعطلة نهاية الأسبوع: الجمعة والسبت.\n\nقدم 2-3 اقتراحات ذكية مختصرة مع إيموجي:\n💡 اقتراح لتوفير أيام الإجازة\n📅 أفضل توقيت\n⚡ نصيحة سريعة' :
      'You are a smart leave assistant. Employee wants leave from ' + start + ' to ' + end + '.\nBalances: ' + balances + '\nWeekend: Friday & Saturday (Saudi).\n\nGive 2-3 smart suggestions with emoji:\n💡 How to save leave days using weekends\n📅 Best timing tip\n⚡ Quick advice';

    const suggestions = await callGemini(prompt, 'suggest_' + start + '_' + end + '_' + lang);
    if (!suggestions) return res.status(503).json({success:false,message:'AI is temporarily unavailable.'});
    res.json({success:true, suggestions});
  } catch(e) { console.error('[AI] Suggest error:', e.message); res.status(500).json({success:false,message:'Error generating suggestions.'}); }
});

// AI 3: Conflict Detection
app.get('/api/ai/conflict-check', requireAuth, async (req, res) => {
  try {
    const { start, end, dept } = req.query;
    if (!start || !end || !dept) return res.status(400).json({success:false,message:'Dates and department required.'});

    const conflicts = dbAll("SELECT user_name,type,start_date,end_date,days FROM leave_requests WHERE department=? AND status IN ('Approved','Pending') AND start_date<=? AND end_date>=?", [dept, end, start]);

    if (conflicts.length === 0) {
      return res.json({success:true, hasConflict:false, message:'No conflicts found. No one from your department is off during these dates.'});
    }

    const conflictList = conflicts.map(c => c.user_name + ' (' + c.type + ': ' + c.start_date + ' to ' + c.end_date + ')').join(', ');
    const deptEmployees = dbAll('SELECT id FROM users WHERE department=? AND is_admin=0', [dept]).length;
    const offCount = conflicts.length;

    const lang = req.query.lang || 'en';
    var warning = '';
    if (lang === 'ar') {
      warning = '⚠️ تنبيه: ' + offCount + ' من ' + deptEmployees + ' موظفين في قسم ' + dept + ' في إجازة خلال هذه الفترة: ' + conflictList;
      if (offCount >= deptEmployees - 1) warning += '\n🔴 تحذير: قد لا يتبقى أحد في القسم!';
    } else {
      warning = '⚠️ Alert: ' + offCount + ' of ' + deptEmployees + ' employees in ' + dept + ' are off during these dates: ' + conflictList;
      if (offCount >= deptEmployees - 1) warning += '\n🔴 Warning: Department may have no one left!';
    }

    res.json({success:true, hasConflict:true, message:warning, conflicts:conflicts});
  } catch(e) { console.error('[AI] Conflict error:', e.message); res.status(500).json({success:false,message:'Error checking conflicts.'}); }
});

// ── HR EDIT BALANCE API ────────────────────────────────────
app.post('/api/admin/update-balance', requireAdmin, (req, res) => {
  try {
    const { userId, vacation, sick, personal, emergency } = req.body;
    if (!userId) return res.status(400).json({success:false,message:'User ID required.'});
    const user = dbGet('SELECT * FROM users WHERE id=?', [userId]);
    if (!user) return res.status(404).json({success:false,message:'User not found.'});
    dbRun('UPDATE users SET leave_vacation=?,leave_sick=?,leave_personal=?,leave_emergency=? WHERE id=?',
      [vacation||0, sick||0, personal||0, emergency||0, userId]);
    cloudUpdate('lv_users', userId, {leave_vacation:vacation||0, leave_sick:sick||0, leave_personal:personal||0, leave_emergency:emergency||0});
    console.log('[HR] Updated balance for:', user.full_name);
    res.json({success:true});
  } catch(e) { res.status(500).json({success:false,message:'Error.'}); }
});

// ── EXPORT PDF ─────────────────────────────────────────────
app.get('/admin/export', requireAdmin, (req, res) => {
  const allLeaves = dbAll('SELECT * FROM leave_requests ORDER BY created_at DESC');
  const employees = dbAll('SELECT * FROM users WHERE is_admin=0 ORDER BY full_name');
  const now = new Date().toLocaleDateString('en-US', {year:'numeric',month:'long',day:'numeric'});

  const leaveRows = allLeaves.map(l =>
    '<tr><td>' + escapeHtml(l.user_name) + '</td><td>' + escapeHtml(l.department) + '</td><td>' + l.type + '</td><td>' + l.start_date + '</td><td>' + l.end_date + '</td><td>' + l.days + '</td><td>' + l.status + '</td></tr>'
  ).join('');

  const empRows = employees.map(e =>
    '<tr><td>' + escapeHtml(e.full_name) + '</td><td>' + escapeHtml(e.department) + '</td><td>' + (e.leave_vacation-e.used_vacation) + '/' + e.leave_vacation + '</td><td>' + (e.leave_sick-e.used_sick) + '/' + e.leave_sick + '</td><td>' + (e.leave_personal-e.used_personal) + '/' + e.leave_personal + '</td><td>' + (e.leave_emergency-e.used_emergency) + '/' + e.leave_emergency + '</td></tr>'
  ).join('');

  res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Leave Report - Watan First Digital</title>
  <style>body{font-family:Arial;padding:30px;color:#333;}h1{color:#2563eb;font-size:22px;}h2{color:#333;font-size:16px;margin-top:24px;border-bottom:2px solid #2563eb;padding-bottom:6px;}
  table{width:100%;border-collapse:collapse;margin-top:10px;font-size:12px;}th{background:#2563eb;color:#fff;padding:8px;text-align:left;}td{padding:6px 8px;border-bottom:1px solid #ddd;}
  tr:nth-child(even){background:#f8f9fa;}.header{display:flex;justify-content:space-between;align-items:center;border-bottom:3px solid #2563eb;padding-bottom:12px;margin-bottom:20px;}
  .print-btn{background:#2563eb;color:#fff;border:none;padding:10px 24px;border-radius:8px;cursor:pointer;font-size:14px;font-weight:600;}
  @media print{.print-btn{display:none;}}</style></head><body>
  <div class="header"><div><h1>Watan First Digital</h1><p style="color:#666;">Leave Report - Generated: ${now}</p></div>
  <button class="print-btn" onclick="window.print()">Print / Save PDF</button></div>
  <h2>Leave Requests (${allLeaves.length} total)</h2>
  <table><thead><tr><th>Employee</th><th>Dept</th><th>Type</th><th>From</th><th>To</th><th>Days</th><th>Status</th></tr></thead><tbody>${leaveRows || '<tr><td colspan="7" style="text-align:center;">No requests</td></tr>'}</tbody></table>
  <h2>Employee Leave Balances</h2>
  <table><thead><tr><th>Employee</th><th>Dept</th><th>Vacation</th><th>Sick</th><th>Personal</th><th>Emergency</th></tr></thead><tbody>${empRows || '<tr><td colspan="6" style="text-align:center;">No employees</td></tr>'}</tbody></table>
  <div style="margin-top:30px;text-align:center;color:#999;font-size:11px;">&copy; ${new Date().getFullYear()} Watan First Digital. All rights reserved.</div>
  </body></html>`);
});

// ── 404 ────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).send(`${pageHead('404')}<body><div style="min-height:100vh;display:flex;align-items:center;justify-content:center;"><div class="card" style="text-align:center;max-width:400px;"><div style="font-size:60px;">&#128517;</div><h2 style="margin:12px 0;">Page Not Found</h2><a href="/" class="btn">Go Home</a></div></div></body></html>`);
});

// ── START ──────────────────────────────────────────────────
async function startServer() {
  const SQL = await initSqlJs();
  db = new SQL.Database();

  db.run(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, full_name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
    password_hash TEXT, department TEXT DEFAULT 'General',
    role TEXT DEFAULT 'employee', is_admin INTEGER DEFAULT 0,
    leave_vacation INTEGER DEFAULT 21, leave_sick INTEGER DEFAULT 10,
    leave_personal INTEGER DEFAULT 5, leave_emergency INTEGER DEFAULT 3,
    used_vacation INTEGER DEFAULT 0, used_sick INTEGER DEFAULT 0,
    used_personal INTEGER DEFAULT 0, used_emergency INTEGER DEFAULT 0,
    remember_token TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS leave_requests (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, user_name TEXT,
    department TEXT, type TEXT NOT NULL, start_date TEXT NOT NULL,
    end_date TEXT NOT NULL, days INTEGER NOT NULL, reason TEXT,
    status TEXT DEFAULT 'Pending', reviewed_by TEXT,
    review_comment TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at TEXT
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, message TEXT NOT NULL,
    is_read INTEGER DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);

  // ── LOAD FROM SUPABASE ──────────────────────────────────
  if (supabase) {
    try {
      console.log('[DB] Loading data from Supabase...');
      const { data: users } = await supabase.from('lv_users').select('*');
      if (users && users.length > 0) {
        let ru = 0;
        for (const u of users) {
          try {
            dbRun('INSERT OR REPLACE INTO users (id,full_name,email,password_hash,department,role,is_admin,leave_vacation,leave_sick,leave_personal,leave_emergency,used_vacation,used_sick,used_personal,used_emergency,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
              [u.id, u.full_name, u.email, u.password_hash, u.department||'General', u.role||'employee', u.is_admin||0, u.leave_vacation||21, u.leave_sick||10, u.leave_personal||5, u.leave_emergency||3, u.used_vacation||0, u.used_sick||0, u.used_personal||0, u.used_emergency||0, u.created_at||new Date().toISOString()]);
            ru++;
          } catch(e) {}
        }
        console.log('[DB] Loaded', ru, 'users from Supabase');
      }
      const { data: leaves } = await supabase.from('lv_requests').select('*');
      if (leaves && leaves.length > 0) {
        let rl = 0;
        for (const l of leaves) {
          try {
            dbRun('INSERT OR REPLACE INTO leave_requests (id,user_id,user_name,department,type,start_date,end_date,days,reason,status,reviewed_by,review_comment,created_at,reviewed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
              [l.id, l.user_id, l.user_name, l.department, l.type, l.start_date, l.end_date, l.days, l.reason, l.status||'Pending', l.reviewed_by, l.review_comment, l.created_at, l.reviewed_at]);
            rl++;
          } catch(e) {}
        }
        console.log('[DB] Loaded', rl, 'leave requests from Supabase');
      }
      const { data: notifs } = await supabase.from('lv_notifications').select('*');
      if (notifs && notifs.length > 0) {
        let rn = 0;
        for (const n of notifs) {
          try { dbRun('INSERT OR REPLACE INTO notifications (id,user_id,message,is_read,created_at) VALUES (?,?,?,?,?)', [n.id, n.user_id, n.message, n.is_read||0, n.created_at]); rn++; } catch(e) {}
        }
        console.log('[DB] Loaded', rn, 'notifications from Supabase');
      }
    } catch(e) { console.log('[DB] Supabase tables not ready yet — using local only'); }
  }

  // Seed admin
  const adminExists = dbGet('SELECT id FROM users WHERE is_admin=1');
  if (!adminExists) {
    const adminId = uuidv4(), adminHash = bcrypt.hashSync('Admin123$', 10);
    dbRun('INSERT INTO users (id,full_name,email,password_hash,department,role,is_admin) VALUES (?,?,?,?,?,?,?)',
      [adminId, 'HR Admin', 'admin@watanfirst.com', adminHash, 'Human Resources', 'admin', 1]);
    cloudInsert('lv_users', {id:adminId, full_name:'HR Admin', email:'admin@watanfirst.com', password_hash:adminHash, department:'Human Resources', role:'admin', is_admin:1, leave_vacation:21, leave_sick:10, leave_personal:5, leave_emergency:3, used_vacation:0, used_sick:0, used_personal:0, used_emergency:0, created_at:new Date().toISOString()});
    console.log('[OK] Admin created: admin@watanfirst.com / Admin123$');
  } else {
    console.log('[OK] Admin loaded:', adminExists.email);
  }

  app.listen(PORT, () => {
    console.log('\n=============================================');
    console.log('  Watan First Digital - Leave Request System');
    console.log('  Port: ' + PORT);
    console.log('  Supabase: ' + (supabase ? 'Connected' : 'Not configured'));
    console.log('  Email: ' + (BREVO_API_KEY ? 'Brevo configured' : 'No BREVO_API_KEY'));
    console.log('=============================================\n');
  });
}

startServer().catch(e => { console.error('Failed to start:', e); process.exit(1); });
