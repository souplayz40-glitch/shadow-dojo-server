'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ==================== PERSISTENT DATABASE ====================
let db = { users: {}, tokens: {} };
try {
  if (fs.existsSync(DB_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      db.users = parsed.users || {};
      db.tokens = parsed.tokens || {};
    }
  }
} catch (err) {
  console.error('Failed to load db.json, starting fresh:', err.message);
}

let saveTimer = null;
function saveDb() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
      fs.renameSync(tmp, DB_FILE);
    } catch (err) {
      console.error('Error saving db.json:', err.message);
    }
  }, 150);
}

// ==================== SECURITY & RANK HELPERS ====================
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, origHex] = String(stored || '').split(':');
  if (!salt || !origHex) return false;
  const hash = crypto.scryptSync(String(password), salt, 32);
  const orig = Buffer.from(origHex, 'hex');
  return hash.length === orig.length && crypto.timingSafeEqual(hash, orig);
}

function beltForElo(elo) {
  if (elo >= 1600) return 'Shadow Master';
  if (elo >= 1400) return 'Black Belt';
  if (elo >= 1250) return 'Red Belt';
  if (elo >= 1120) return 'Blue Belt';
  if (elo >= 1040) return 'Green Belt';
  if (elo >= 960)  return 'Yellow Belt';
  return 'White Belt';
}

function normalizeUsername(u) {
  return String(u || '').trim().toLowerCase().replace(/^@+/, '');
}

// ==================== LIVE MEMORY STATE ====================
const onlineSockets = new Map(); // username -> ws
const matches = new Map();       // matchId -> { id, host, guest, stageId, finished }
const pendingChallenges = new Map(); // challengeId -> { id, from, to, loadout, createdAt }
const quickQueue = [];           // [{ username, loadout }]

function getStatus(username) {
  if (!onlineSockets.has(username)) return 'offline';
  for (const m of matches.values()) {
    if (!m.finished && (m.host === username || m.guest === username)) return 'in_match';
  }
  return 'online';
}

function publicUser(u) {
  return {
    username: u.username,
    displayName: u.displayName,
    favChar: u.favChar || 'chand',
    wins: u.wins || 0,
    losses: u.losses || 0,
    elo: u.elo || 1000,
    belt: beltForElo(u.elo || 1000),
    status: getStatus(u.username)
  };
}

function fullProfile(u) {
  return {
    ...publicUser(u),
    friends: (u.friends || []).map(f => db.users[f] ? publicUser(db.users[f]) : null).filter(Boolean),
    incomingRequests: (u.incomingRequests || []).map(f => db.users[f] ? publicUser(db.users[f]) : null).filter(Boolean),
    outgoingRequests: (u.outgoingRequests || []).map(f => db.users[f] ? publicUser(db.users[f]) : null).filter(Boolean)
  };
}

function sendJson(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function sendToUser(username, obj) {
  const ws = onlineSockets.get(username);
  if (ws) sendJson(ws, obj);
}

function notifyFriendsPresence(username) {
  const u = db.users[username];
  if (!u) return;
  for (const fr of (u.friends || [])) {
    if (onlineSockets.has(fr) && db.users[fr]) {
      sendToUser(fr, { t: 'profile_sync', profile: fullProfile(db.users[fr]) });
    }
  }
}

function removeFromQueue(username) {
  const idx = quickQueue.findIndex(q => q.username === username);
  if (idx !== -1) quickQueue.splice(idx, 1);
}

function cleanupMatchFor(username, reason = 'Opponent disconnected') {
  for (const [id, m] of matches.entries()) {
    if (m.host === username || m.guest === username) {
      const opp = m.host === username ? m.guest : m.host;
      if (!m.finished) {
        sendToUser(opp, { t: 'match_ended', matchId: id, reason });
      }
      matches.delete(id);
      notifyFriendsPresence(m.host);
      notifyFriendsPresence(m.guest);
    }
  }
}

function startMatch(hostUser, guestUser, hostLoadout, guestLoadout) {
  removeFromQueue(hostUser);
  removeFromQueue(guestUser);
  const matchId = 'm_' + crypto.randomBytes(6).toString('hex');
  const stageId = (hostLoadout && hostLoadout.stageId) || 'bamboo';
  matches.set(matchId, { id: matchId, host: hostUser, guest: guestUser, stageId, finished: false });

  const hProfile = publicUser(db.users[hostUser]);
  const gProfile = publicUser(db.users[guestUser]);

  sendToUser(hostUser, {
    t: 'match_joined', matchId, role: 'host', stageId,
    opponent: gProfile, myLoadout: hostLoadout || {}, oppLoadout: guestLoadout || {}
  });
  sendToUser(guestUser, {
    t: 'match_joined', matchId, role: 'client', stageId,
    opponent: hProfile, myLoadout: guestLoadout || {}, oppLoadout: hostLoadout || {}
  });

  notifyFriendsPresence(hostUser);
  notifyFriendsPresence(guestUser);
}

// ==================== HTTP + WEBSOCKET SERVER ====================
const app = express();
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});

app.get('/health', (req, res) => {
  res.json({
    ok: true,
    service: 'Shadow Dojo II: Reborn Worldwide Server',
    version: '2.3.0',
    registeredWarriors: Object.keys(db.users).length,
    onlineNow: onlineSockets.size,
    activeMatches: matches.size
  });
});

app.get('/', (req, res) => {
  res.send(`<!doctype html><html><body style="background:#0c0a09;color:#fde68a;font-family:sans-serif;padding:32px">
    <h1>⚔️ Shadow Dojo II: Reborn — Worldwide Server Online</h1>
    <p>Registered Warriors: <b>${Object.keys(db.users).length}</b> · Online Now: <b>${onlineSockets.size}</b> · Active Matches: <b>${matches.size}</b></p>
    <p style="color:#a8a29e">Connect from the Shadow Dojo II: Reborn Android APK or HTML5 app using this server's <code>wss://</code> URL.</p>
  </body></html>`);
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.username = null;
  ws.isAlive = true;

  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!m || !m.t) return;

    if (m.t === 'ping') {
      return sendJson(ws, { t: 'pong', ts: m.ts || Date.now() });
    }

    // ---------- AUTH ----------
    if (m.t === 'register') {
      const username = normalizeUsername(m.username);
      const password = String(m.password || '');
      const displayName = String(m.displayName || username).trim().slice(0, 22) || username;
      const favChar = String(m.favChar || 'chand');

      if (!/^[a-z0-9_]{3,18}$/.test(username)) {
        return sendJson(ws, { t: 'auth_err', msg: 'Username must be 3–18 letters, numbers, or underscores.' });
      }
      if (password.length < 4) {
        return sendJson(ws, { t: 'auth_err', msg: 'Password must be at least 4 characters.' });
      }
      if (db.users[username]) {
        return sendJson(ws, { t: 'auth_err', msg: `Username @${username} is already taken.` });
      }

      const user = {
        username, displayName, favChar,
        passwordHash: hashPassword(password),
        wins: 0, losses: 0, elo: 1000,
        friends: [], incomingRequests: [], outgoingRequests: [],
        createdAt: Date.now()
      };
      db.users[username] = user;
      const token = crypto.randomBytes(24).toString('hex');
      db.tokens[token] = username;
      saveDb();

      ws.username = username;
      onlineSockets.set(username, ws);
      sendJson(ws, { t: 'auth_ok', token, profile: fullProfile(user) });
      return;
    }

    if (m.t === 'login') {
      const username = normalizeUsername(m.username);
      const user = db.users[username];
      if (!user || !verifyPassword(m.password || '', user.passwordHash)) {
        return sendJson(ws, { t: 'auth_err', msg: 'Invalid username or password.' });
      }
      const prev = onlineSockets.get(username);
      if (prev && prev !== ws) {
        sendJson(prev, { t: 'kicked', msg: 'Signed in from another device.' });
        try { prev.close(); } catch (_) {}
      }
      const token = crypto.randomBytes(24).toString('hex');
      db.tokens[token] = username;
      saveDb();

      ws.username = username;
      onlineSockets.set(username, ws);
      sendJson(ws, { t: 'auth_ok', token, profile: fullProfile(user) });
      notifyFriendsPresence(username);
      return;
    }

    if (m.t === 'auth_token') {
      const username = db.tokens[String(m.token || '')];
      const user = username ? db.users[username] : null;
      if (!user) {
        return sendJson(ws, { t: 'auth_err', msg: 'Session expired. Please log in again.' });
      }
      ws.username = username;
      onlineSockets.set(username, ws);
      sendJson(ws, { t: 'auth_ok', token: m.token, profile: fullProfile(user) });
      notifyFriendsPresence(username);
      return;
    }

    // Require login for everything below
    if (!ws.username || !db.users[ws.username]) {
      return sendJson(ws, { t: 'err', msg: 'Please log in first.' });
    }
    const me = db.users[ws.username];

    if (m.t === 'logout') {
      if (m.token && db.tokens[m.token] === me.username) {
        delete db.tokens[m.token];
        saveDb();
      }
      removeFromQueue(me.username);
      cleanupMatchFor(me.username, 'Opponent logged out');
      onlineSockets.delete(me.username);
      notifyFriendsPresence(me.username);
      ws.username = null;
      return sendJson(ws, { t: 'logged_out' });
    }

    if (m.t === 'update_profile') {
      if (m.displayName) me.displayName = String(m.displayName).trim().slice(0, 22) || me.username;
      if (m.favChar) me.favChar = String(m.favChar);
      saveDb();
      sendJson(ws, { t: 'profile_sync', profile: fullProfile(me) });
      notifyFriendsPresence(me.username);
      return;
    }

    // ---------- SEARCH & LEADERBOARD ----------
    if (m.t === 'search_users') {
      const q = normalizeUsername(m.query);
      const results = Object.values(db.users)
        .filter(u => u.username !== me.username && (!q || u.username.includes(q) || u.displayName.toLowerCase().includes(q)))
        .slice(0, 20)
        .map(u => {
          let rel = 'none';
          if (me.friends.includes(u.username)) rel = 'friend';
          else if (me.outgoingRequests.includes(u.username)) rel = 'outgoing';
          else if (me.incomingRequests.includes(u.username)) rel = 'incoming';
          return { ...publicUser(u), relation: rel };
        });
      return sendJson(ws, { t: 'search_results', results });
    }

    if (m.t === 'leaderboard') {
      const board = Object.values(db.users)
        .sort((a, b) => (b.elo - a.elo) || (b.wins - a.wins))
        .slice(0, 25)
        .map(publicUser);
      return sendJson(ws, { t: 'leaderboard_data', board, onlineCount: onlineSockets.size });
    }

    // ---------- FRIEND REQUESTS ----------
    if (m.t === 'friend_request') {
      const targetName = normalizeUsername(m.to);
      const target = db.users[targetName];
      if (!target) return sendJson(ws, { t: 'toast', kind: 'err', msg: `Player @${targetName} not found.` });
      if (targetName === me.username) return sendJson(ws, { t: 'toast', kind: 'err', msg: 'You cannot add yourself.' });
      if (me.friends.includes(targetName)) return sendJson(ws, { t: 'toast', kind: 'info', msg: `@${targetName} is already your friend.` });

      // If they already sent us a request, auto-accept!
      if (me.incomingRequests.includes(targetName)) {
        me.incomingRequests = me.incomingRequests.filter(x => x !== targetName);
        target.outgoingRequests = target.outgoingRequests.filter(x => x !== me.username);
        if (!me.friends.includes(targetName)) me.friends.push(targetName);
        if (!target.friends.includes(me.username)) target.friends.push(me.username);
        saveDb();
        sendJson(ws, { t: 'profile_sync', profile: fullProfile(me) });
        sendJson(ws, { t: 'toast', kind: 'ok', msg: `You and @${targetName} are now friends!` });
        sendToUser(targetName, { t: 'profile_sync', profile: fullProfile(target) });
        sendToUser(targetName, { t: 'toast', kind: 'ok', msg: `@${me.username} accepted your friend request!` });
        return;
      }

      if (!me.outgoingRequests.includes(targetName)) me.outgoingRequests.push(targetName);
      if (!target.incomingRequests.includes(me.username)) target.incomingRequests.push(me.username);
      saveDb();

      sendJson(ws, { t: 'profile_sync', profile: fullProfile(me) });
      sendJson(ws, { t: 'toast', kind: 'ok', msg: `Friend request sent to @${targetName}!` });
      sendToUser(targetName, { t: 'profile_sync', profile: fullProfile(target) });
      sendToUser(targetName, { t: 'toast', kind: 'info', msg: `New friend request from @${me.username}!` });
      return;
    }

    if (m.t === 'friend_respond') {
      const fromName = normalizeUsername(m.from);
      const sender = db.users[fromName];
      me.incomingRequests = me.incomingRequests.filter(x => x !== fromName);
      if (sender) {
        sender.outgoingRequests = sender.outgoingRequests.filter(x => x !== me.username);
        if (m.accept) {
          if (!me.friends.includes(fromName)) me.friends.push(fromName);
          if (!sender.friends.includes(me.username)) sender.friends.push(me.username);
          sendToUser(fromName, { t: 'toast', kind: 'ok', msg: `@${me.username} accepted your friend request!` });
        }
        sendToUser(fromName, { t: 'profile_sync', profile: fullProfile(sender) });
      }
      saveDb();
      sendJson(ws, { t: 'profile_sync', profile: fullProfile(me) });
      sendJson(ws, { t: 'toast', kind: m.accept ? 'ok' : 'info', msg: m.accept ? `Added @${fromName} as a friend!` : `Declined request from @${fromName}.` });
      return;
    }

    if (m.t === 'friend_remove') {
      const targetName = normalizeUsername(m.username);
      const target = db.users[targetName];
      me.friends = me.friends.filter(x => x !== targetName);
      if (target) {
        target.friends = target.friends.filter(x => x !== me.username);
        sendToUser(targetName, { t: 'profile_sync', profile: fullProfile(target) });
      }
      saveDb();
      sendJson(ws, { t: 'profile_sync', profile: fullProfile(me) });
      return;
    }

    // ---------- FRIEND DUEL CHALLENGES ----------
    if (m.t === 'challenge_send') {
      const toName = normalizeUsername(m.to);
      if (!onlineSockets.has(toName)) {
        return sendJson(ws, { t: 'toast', kind: 'err', msg: `@${toName} is currently offline.` });
      }
      if (getStatus(toName) === 'in_match') {
        return sendJson(ws, { t: 'toast', kind: 'err', msg: `@${toName} is already in a match.` });
      }
      const id = 'ch_' + crypto.randomBytes(5).toString('hex');
      pendingChallenges.set(id, { id, from: me.username, to: toName, loadout: m.loadout || {}, createdAt: Date.now() });
      sendJson(ws, { t: 'toast', kind: 'ok', msg: `Duel challenge sent to @${toName}! Waiting for them to accept...` });
      sendToUser(toName, { t: 'challenge_received', challengeId: id, from: publicUser(me) });
      return;
    }

    if (m.t === 'challenge_respond') {
      const ch = pendingChallenges.get(m.challengeId);
      if (!ch || ch.to !== me.username) {
        return sendJson(ws, { t: 'toast', kind: 'err', msg: 'Challenge expired.' });
      }
      pendingChallenges.delete(ch.id);
      if (!m.accept) {
        sendToUser(ch.from, { t: 'toast', kind: 'info', msg: `@${me.username} declined your duel challenge.` });
        return;
      }
      if (!onlineSockets.has(ch.from)) {
        return sendJson(ws, { t: 'toast', kind: 'err', msg: `@${ch.from} went offline.` });
      }
      startMatch(ch.from, me.username, ch.loadout, m.loadout || {});
      return;
    }

    // ---------- QUICK MATCH (WORLDWIDE QUEUE) ----------
    if (m.t === 'quick_match_join') {
      removeFromQueue(me.username);
      if (quickQueue.length > 0) {
        const opp = quickQueue.shift();
        if (opp && opp.username !== me.username && onlineSockets.has(opp.username)) {
          startMatch(opp.username, me.username, opp.loadout, m.loadout || {});
          return;
        }
      }
      quickQueue.push({ username: me.username, loadout: m.loadout || {} });
      return sendJson(ws, { t: 'quick_match_waiting', msg: 'Searching for a warrior worldwide...' });
    }

    if (m.t === 'quick_match_leave') {
      removeFromQueue(me.username);
      return sendJson(ws, { t: 'quick_match_cancelled' });
    }

    // ---------- REAL-TIME PVP COMBAT RELAY ----------
    if (m.t === 'relay') {
      const match = matches.get(m.matchId);
      if (!match) return;
      const target = match.host === me.username ? match.guest : (match.guest === me.username ? match.host : null);
      if (target) {
        sendToUser(target, { t: 'relay', matchId: match.id, payload: m.payload });
      }
      return;
    }

    if (m.t === 'match_leave') {
      cleanupMatchFor(me.username, `@${me.username} left the match`);
      return;
    }

    if (m.t === 'match_result') {
      const match = matches.get(m.matchId);
      if (!match || match.host !== me.username || match.finished) return;
      match.finished = true;
      const hostU = db.users[match.host];
      const guestU = db.users[match.guest];
      if (hostU && guestU) {
        const hostWon = m.winner === 'host';
        const expHost = 1 / (1 + Math.pow(10, (guestU.elo - hostU.elo) / 400));
        const delta = Math.max(12, Math.round(32 * ((hostWon ? 1 : 0) - expHost)));
        if (hostWon) {
          hostU.wins++; hostU.elo += Math.abs(delta);
          guestU.losses++; guestU.elo = Math.max(600, guestU.elo - Math.abs(delta));
        } else {
          guestU.wins++; guestU.elo += Math.abs(delta);
          hostU.losses++; hostU.elo = Math.max(600, hostU.elo - Math.abs(delta));
        }
        saveDb();
        sendToUser(hostU.username, { t: 'profile_sync', profile: fullProfile(hostU) });
        sendToUser(guestU.username, { t: 'profile_sync', profile: fullProfile(guestU) });
      }
      return;
    }
  });

  ws.on('close', () => {
    if (ws.username && onlineSockets.get(ws.username) === ws) {
      const uname = ws.username;
      onlineSockets.delete(uname);
      removeFromQueue(uname);
      cleanupMatchFor(uname, `@${uname} disconnected`);
      notifyFriendsPresence(uname);
    }
  });
});

// Heartbeat to clean up dead mobile sockets
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, () => {
  console.log(`⚔️ Shadow Dojo II: Reborn Worldwide Server running on port ${PORT}`);
});
