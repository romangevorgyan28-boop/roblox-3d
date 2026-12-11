// ============================================================
// ROBLOX 3D ULTIMATE — СЕРВЕР v4
// Аккаунты (email+пароль), фильтр ников, уникальность,
// восстановление пароля, rate-limit, античит, фикс клонов.
// ============================================================
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
const PORT = process.env.PORT || 3000;

// ---------- Защита HTTP ----------
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.static(__dirname, { dotfiles: 'deny', maxAge: '1h' }));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ---------- Хранилище аккаунтов ----------
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR);
const ACC_FILE = path.join(DATA_DIR, 'accounts.json');
const OUT_FILE = path.join(DATA_DIR, 'outbox.json');
let accounts = {};   // nickLower -> account
let outbox = [];     // письма (заглушка SMTP, подключишь позже)
try { accounts = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8')); } catch (e) {}
try { outbox = JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')); } catch (e) {}
let saveTimer = null;
function saveAccounts() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFileSync(ACC_FILE, JSON.stringify(accounts));
    fs.writeFileSync(OUT_FILE, JSON.stringify(outbox.slice(-500)));
  }, 500);
}
// ВНИМАНИЕ: на Render free диск сбрасывается при редеплое.
// Для постоянных аккаунтов подключи БД (Render Postgres / MongoDB).

// ---------- Фильтр ников ----------
const BAD_ROOTS = ['хуй','пизд','еба','ебл','бля','сука','муд','ганд','дроч','залуп','манда','говн','сран','fuck','shit','bitch','nigger','nigga','faggot','cunt','dick','porn','xxx','hitler','nazi'];
const RESERVED = ['admin','moderator','system','roblox','server','support','owner','bot','root','null','undefined'];
function normalizeNick(s) {
  return String(s).toLowerCase()
    .replace(/0/g,'o').replace(/1/g,'i').replace(/3/g,'e').replace(/@/g,'a').replace(/\$/g,'s')
    .replace(/[^a-zа-яё]/gi,'');
}
function nickProblem(nick) {
  if (!/^[a-zA-Z0-9_а-яА-ЯёЁ]{3,16}$/.test(nick)) return 'Ник: 3-16 символов, буквы/цифры/_';
  const low = nick.toLowerCase();
  if (RESERVED.includes(low)) return 'Этот ник зарезервирован';
  const norm = normalizeNick(nick);
  for (const bad of BAD_ROOTS) if (norm.includes(bad)) return 'Ник содержит запрещённые слова';
  if (accounts[low]) return 'Ник уже занят';
  return null;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function hashPass(pass, salt) { return crypto.scryptSync(pass, salt, 64).toString('hex'); }
function sendMail(to, subject, text) {
  // Заглушка SMTP. Позже подключи nodemailer/SMTP-провайдера.
  outbox.push({ to, subject, text, ts: Date.now() });
  console.log(`[MAIL] to=${to} subj=${subject} text=${text}`);
  saveAccounts();
}

// ---------- Игроки и защита WS ----------
const players = new Map();          // pid -> player
const ipConns = new Map();          // ip -> count
const banned = new Map();           // ip -> until
const MAX_PLAYERS = 200, MAX_IP_CONNS = 6;
const shooter = { state:'lobby', map:'arena', red:[], blue:[], redScore:0, blueScore:0, timer:180, interval:null, waiting:[] };

function ipOf(ws) { return ws._ip || 'unknown'; }
function isBanned(ip) { const t = banned.get(ip); if (!t) return false; if (Date.now() > t) { banned.delete(ip); return false; } return true; }
function ban(ip, ms) { banned.set(ip, Date.now() + ms); console.log(`[BAN] ${ip} ${ms}ms`); }

wss.on('connection', (ws, req) => {
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
  ws._ip = ip;
  if (isBanned(ip)) { ws.close(); return; }
  const c = (ipConns.get(ip) || 0) + 1;
  if (c > MAX_IP_CONNS) { ws.send(JSON.stringify({ type:'error', msg:'Слишком много подключений с твоего IP' })); ws.close(); return; }
  ipConns.set(ip, c);

  let pid = null, budget = 60, lastBudget = Date.now();

  ws.on('message', (raw) => {
    // Rate-limit: 60 сообщений/сек на соединение
    const now = Date.now();
    budget = Math.min(60, budget + (now - lastBudget) * 0.06); lastBudget = now;
    if (budget < 1) { ban(ip, 60000); ws.close(); return; }
    budget -= 1;
    let d; try { d = JSON.parse(raw); } catch (e) { return; }
    if (!d || typeof d.type !== 'string') return;

    // ===== РЕГИСТРАЦИЯ =====
    if (d.type === 'register') {
      const nick = String(d.nick || '').trim();
      const email = String(d.email || '').trim().toLowerCase();
      const pass = String(d.pass || '');
      const prob = nickProblem(nick);
      if (prob) return ws.send(JSON.stringify({ type:'auth_error', msg:prob }));
      if (!EMAIL_RE.test(email)) return ws.send(JSON.stringify({ type:'auth_error', msg:'Некорректный email' }));
      if (Object.values(accounts).some(a => a.email === email)) return ws.send(JSON.stringify({ type:'auth_error', msg:'Email уже привязан к аккаунту' }));
      if (pass.length < 6) return ws.send(JSON.stringify({ type:'auth_error', msg:'Пароль минимум 6 символов' }));
      const salt = crypto.randomBytes(16).toString('hex');
      const acc = { nick, email, salt, hash: hashPass(pass, salt), token: crypto.randomBytes(24).toString('hex'), created: Date.now() };
      accounts[nick.toLowerCase()] = acc; saveAccounts();
      sendMail(email, 'Добро пожаловать в Roblox 3D', 'Твой аккаунт создан. Ник: ' + nick);
      return loginAs(ws, acc, ip);
    }
    // ===== ВХОД =====
    if (d.type === 'login') {
      const acc = accounts[String(d.nick || '').trim().toLowerCase()];
      if (!acc || acc.hash !== hashPass(String(d.pass || ''), acc.salt))
        return ws.send(JSON.stringify({ type:'auth_error', msg:'Неверный ник или пароль' }));
      return loginAs(ws, acc, ip);
    }
    // ===== ВОССТАНОВЛЕНИЕ =====
    if (d.type === 'recover') {
      const email = String(d.email || '').trim().toLowerCase();
      const acc = Object.values(accounts).find(a => a.email === email);
      if (acc) {
        acc.resetCode = String(crypto.randomInt(100000, 999999));
        acc.resetExp = Date.now() + 15 * 60000; saveAccounts();
        sendMail(email, 'Код восстановления', 'Код: ' + acc.resetCode + ' (действует 15 минут)');
      }
      return ws.send(JSON.stringify({ type:'recover_ok', msg:'Если email существует — код отправлен' }));
    }
    if (d.type === 'reset') {
      const email = String(d.email || '').trim().toLowerCase();
      const acc = Object.values(accounts).find(a => a.email === email);
      if (!acc || !acc.resetCode || acc.resetCode !== String(d.code) || Date.now() > acc.resetExp)
        return ws.send(JSON.stringify({ type:'auth_error', msg:'Неверный или просроченный код' }));
      if (String(d.pass || '').length < 6) return ws.send(JSON.stringify({ type:'auth_error', msg:'Пароль минимум 6 символов' }));
      acc.salt = crypto.randomBytes(16).toString('hex');
      acc.hash = hashPass(String(d.pass), acc.salt);
      acc.resetCode = null; acc.token = crypto.randomBytes(24).toString('hex'); saveAccounts();
      return ws.send(JSON.stringify({ type:'reset_ok', msg:'Пароль изменён, войди заново' }));
    }
    // ===== АВТОРИЗАЦИЯ ПО ТОКЕНУ =====
    if (d.type === 'auth') {
      const acc = Object.values(accounts).find(a => a.token === d.token);
      if (!acc) return ws.send(JSON.stringify({ type:'auth_error', msg:'Сессия устарела, войди заново' }));
      return loginAs(ws, acc, ip);
    }

    if (!pid || !players.has(pid)) return;
    const p = players.get(pid);

    if (d.type === 'input') {
      p.input = {
        f: typeof d.f === 'number' ? Math.max(-1, Math.min(1, d.f)) : 0,
        r: typeof d.r === 'number' ? Math.max(-1, Math.min(1, d.r)) : 0,
        jump: !!d.jump, car: !!d.car
      };
      if (typeof d.yaw === 'number' && isFinite(d.yaw)) p.yaw = d.yaw;
    }
    if (d.type === 'join') {
      leaveGame(p);
      p.game = String(d.gameId || 'menu');
      p.health = 100; p.x = (Math.random() - .5) * 8; p.z = (Math.random() - .5) * 8; p.y = 1; p.team = null;
      if (p.game === 'shooter') {
        if (shooter.state === 'playing') { shooter.waiting.push(pid); ws.send(JSON.stringify({ type:'waiting_lobby', msg:'Раунд идёт, жди окончания' })); }
        broadcastShooterState();
      }
    }
    if (d.type === 'leave') leaveGame(p);
    if (d.type === 'select_map' && shooter.state === 'map_select') { shooter.map = d.map === 'city' ? 'city' : 'arena'; shooter.state = 'team_select'; broadcastShooterState(); }
    if (d.type === 'select_team' && shooter.state === 'team_select') {
      const t = d.team === 'red' ? 'red' : d.team === 'blue' ? 'blue' : null;
      if (!t) return;
      const list = shooter[t];
      if (list.length < 2 && !shooter.red.includes(pid) && !shooter.blue.includes(pid)) {
        list.push(pid); p.team = t; broadcastShooterState();
        if (shooter.red.length === 2 && shooter.blue.length === 2) setTimeout(startRound, 1500);
      }
    }
    if (d.type === 'action' && p.game === 'shooter' && shooter.state === 'playing' && p.team) {
      if (now - p.lastShot < 250) return; p.lastShot = now;
      const enemies = p.team === 'red' ? shooter.blue : shooter.red;
      let hitId = null;
      for (const oid of enemies) {
        const o = players.get(oid); if (!o || o.health <= 0) continue;
        const dx = o.x - p.x, dz = o.z - p.z, dist = Math.hypot(dx, dz);
        if (dist > 45) continue;
        const ang = Math.atan2(-dx, -dz);           // направление взгляда стрелка
        let diff = Math.abs(ang - p.yaw) % (Math.PI * 2); if (diff > Math.PI) diff = Math.PI * 2 - diff;
        if (diff < 0.35) { hitId = oid; o.health -= 34;
          if (o.health <= 0) {
            shooter[p.team + 'Score']++;
            o.health = 100; o.x = p.team === 'red' ? 20 : -20; o.z = (Math.random() - .5) * 10;
            broadcastShooter({ type:'kill', killer:p.nick, victim:o.nick });
            broadcastShooterState();
          }
          break;
        }
      }
      broadcastShooter({ type:'shot', from:pid, hit:hitId });
    }
    if (d.type === 'chat') {
      const msg = String(d.msg || '').replace(/[<>&]/g, '').trim().slice(0, 200);
      if (!msg || now - p.lastChat < 500) return; p.lastChat = now;
      broadcastGame(p.game, { type:'chat', name:p.nick, msg });
    }
    if (d.type === 'rename') {
      const nick = String(d.nick || '').trim();
      const prob = nickProblem(nick);
      if (prob) return ws.send(JSON.stringify({ type:'auth_error', msg:prob }));
      const acc = accounts[p.nick.toLowerCase()];
      delete accounts[p.nick.toLowerCase()];
      acc.nick = nick; accounts[nick.toLowerCase()] = acc; p.nick = nick; saveAccounts();
      ws.send(JSON.stringify({ type:'renamed', nick }));
    }
  });

  ws.on('close', () => {
    ipConns.set(ip, Math.max(0, (ipConns.get(ip) || 1) - 1));
    if (pid && players.has(pid)) { leaveGame(players.get(pid)); players.delete(pid); broadcastShooterState(); }
  });
  ws.isAlive = true; ws.on('pong', () => ws.isAlive = true);
});

function loginAs(ws, acc, ip) {
  if (players.size >= MAX_PLAYERS) return ws.send(JSON.stringify({ type:'auth_error', msg:'Сервер переполнен' }));
  // Анти-клон: выкидываем старую сессию этого аккаунта
  for (const [oid, op] of players) if (op.nick === acc.nick) { op.ws.send(JSON.stringify({ type:'kicked', msg:'Вход с другого устройства' })); op.ws.close(); players.delete(oid); }
  const pid = crypto.randomBytes(6).toString('hex');
  players.set(pid, { ws, nick:acc.nick, game:'menu', x:0, y:1, z:0, yaw:0, health:100, team:null, input:{f:0,r:0,jump:false,car:false}, lastShot:0, lastChat:0 });
  ws.send(JSON.stringify({ type:'authed', id:pid, nick:acc.nick, token:acc.token, email:acc.email }));
  console.log(`[+] ${acc.nick} (${ip})`);
}
function leaveGame(p) {
  if (p.game === 'shooter') {
    shooter.red = shooter.red.filter(i => i !== p.ws && i !== pidOf(p));
    shooter.blue = shooter.blue.filter(i => i !== pidOf(p));
    shooter.waiting = shooter.waiting.filter(i => i !== pidOf(p));
    if (shooter.state === 'playing' && (shooter.red.length < 1 || shooter.blue.length < 1)) endRound();
  }
  p.game = 'menu';
}
function pidOf(p) { for (const [id, pl] of players) if (pl === p) return id; return null; }

function startRound() {
  shooter.state = 'playing'; shooter.timer = 180; shooter.redScore = 0; shooter.blueScore = 0;
  const spawn = (pid, team) => { const p = players.get(pid); if (!p) return;
    p.health = 100; p.team = team; p.x = team === 'red' ? -20 : 20; p.z = (Math.random() - .5) * 10; p.y = 1;
    p.ws.send(JSON.stringify({ type:'round_start', team, time:180 })); };
  shooter.red.forEach(pid => spawn(pid, 'red'));
  shooter.blue.forEach(pid => spawn(pid, 'blue'));
  shooter.waiting.forEach(pid => { const t = Math.random() > .5 ? 'red' : 'blue'; shooter[t].push(pid); spawn(pid, t); });
  shooter.waiting = [];
  broadcastShooterState();
  shooter.interval = setInterval(() => {
    shooter.timer--;
    if (shooter.timer <= 0) endRound();
    else broadcastShooter({ type:'timer', time:shooter.timer });
  }, 1000);
}
function endRound() {
  clearInterval(shooter.interval); shooter.interval = null;
  const w = shooter.redScore > shooter.blueScore ? 'red' : shooter.blueScore > shooter.redScore ? 'blue' : 'draw';
  broadcastShooter({ type:'round_end', winner:w, redScore:shooter.redScore, blueScore:shooter.blueScore });
  setTimeout(() => {
    shooter.state = 'lobby'; shooter.red = []; shooter.blue = []; shooter.waiting = [];
    players.forEach(p => { if (p.game === 'shooter') { p.team = null; p.ws.send(JSON.stringify({ type:'back_lobby' })); } });
    broadcastShooterState();
  }, 5000);
}
function broadcastShooterState() {
  const sp = [...players.values()].filter(p => p.game === 'shooter');
  if (shooter.state === 'lobby' && sp.length >= 4) shooter.state = 'map_select';
  const data = { type:'shooter_state', state:shooter.state, count:sp.length, red:shooter.red.map(i => players.get(i)?.nick).filter(Boolean), blue:shooter.blue.map(i => players.get(i)?.nick).filter(Boolean), redScore:shooter.redScore, blueScore:shooter.blueScore };
  sp.forEach(p => { try { p.ws.send(JSON.stringify(data)); } catch (e) {} });
}
function broadcastShooter(d) { broadcastGame('shooter', d); }
function broadcastGame(game, d) {
  const s = JSON.stringify(d);
  players.forEach(p => { if (p.ws.readyState === 1 && p.game === game) try { p.ws.send(s); } catch (e) {} });
}

// ---------- ФИЗИКА + СНАПШОТЫ 20 Гц (фикс "стоят на месте") ----------
setInterval(() => {
  const now = Date.now();
  players.forEach(p => {
    if (p.ws.readyState !== 1 || p.game === 'menu') return;
    const sp = p.input.car ? 0.45 : 0.16;
    const fx = -Math.sin(p.yaw), fz = -Math.cos(p.yaw), rx = Math.cos(p.yaw), rz = -Math.sin(p.yaw);
    const nx = p.x + (p.input.f * fx + p.input.r * rx) * sp;
    const nz = p.z + (p.input.f * fz + p.input.r * rz) * sp;
    if (Math.hypot(nx - p.x, nz - p.z) <= 0.6) { p.x = Math.max(-95, Math.min(95, nx)); p.z = Math.max(-95, Math.min(95, nz)); }
    if (p.input.jump && p.y <= 1.05 && !p.input.car) { p.y = 3.2; p.input.jump = false; }
    if (p.y > 1) p.y = Math.max(1, p.y - 0.22);
    p.move = Math.hypot(p.input.f, p.input.r) > 0.05 ? 1 : 0;   // флаг ходьбы для анимации
  });
  // КАЖДОМУ игроку — полный список соседей по его игре (клиент удалит лишние меши = фикс клонов)
  players.forEach(p => {
    if (p.ws.readyState !== 1 || p.game === 'menu') return;
    const list = [];
    players.forEach((o, oid) => {
      if (o === p || o.game !== p.game) return;
      list.push({ id:oid, nick:o.nick, x:+o.x.toFixed(2), y:+o.y.toFixed(2), z:+o.z.toFixed(2), yaw:+o.yaw.toFixed(2), team:o.team, health:o.health, move:o.move, car:o.input.car ? 1 : 0 });
    });
    try { p.ws.send(JSON.stringify({ type:'snapshot', players:list, health:p.health, team:p.team })); } catch (e) {}
  });
}, 50);

setInterval(() => { wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); }); }, 15000);

server.listen(PORT, '0.0.0.0', () => console.log(`✅ Server v4 on ${PORT}`));
