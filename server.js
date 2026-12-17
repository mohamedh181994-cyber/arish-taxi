// تاكسي العريش — تطبيق ويب كامل بدون أي مكتبات خارجية
// Node.js فقط (http + node:sqlite المدمجة) عشان يتنشر مجانًا بسهولة.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin1234';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const FARE = 30;               // الأجرة الثابتة داخل البلد
const RIDE_FEE = 1;            // جنيه عن كل راكب يقبله السواق
const TRIAL_CREDITS = 20;      // رحلات تجريبية مجانية
const ZONE_PRIORITY_MS = 30000; // أول 30 ثانية لسواقين منطقة الراكب بس

const ZONES = ['وسط البلد', 'المساعيد', 'الريسة', 'ضاحية السلام', 'أبي صقل', 'عاطف السادات', 'الميناء', 'الجامعة', 'الصفا', 'الكرامة'];

const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS drivers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, phone TEXT UNIQUE NOT NULL, plate TEXT NOT NULL,
  zone TEXT NOT NULL, pin_hash TEXT NOT NULL, salt TEXT NOT NULL,
  credits INTEGER NOT NULL DEFAULT ${TRIAL_CREDITS},
  available INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS passengers(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT, phone TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS rides(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  passenger_name TEXT, passenger_phone TEXT NOT NULL,
  pickup_zone TEXT NOT NULL, pickup_text TEXT, destination TEXT NOT NULL,
  out_of_town INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  driver_id INTEGER, created_at INTEGER NOT NULL,
  accepted_at INTEGER, completed_at INTEGER);
CREATE TABLE IF NOT EXISTS wallet_tx(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  driver_id INTEGER NOT NULL, amount INTEGER NOT NULL,
  type TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, kind TEXT NOT NULL, ref_id INTEGER, created_at INTEGER NOT NULL);
`);

const now = () => Date.now();
const hashPin = (pin, salt) => crypto.createHash('sha256').update(salt + ':' + pin).digest('hex');
const newToken = (kind, refId) => {
  const t = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO sessions(token,kind,ref_id,created_at) VALUES(?,?,?,?)').run(t, kind, refId, now());
  return t;
};
const sessionOf = (req) => {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (!t) return null;
  return db.prepare('SELECT * FROM sessions WHERE token=?').get(t) || null;
};
const cleanPhone = (p) => String(p || '').replace(/[^0-9+]/g, '');
const validPhone = (p) => /^01[0-9]{9}$/.test(p);

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}
const driverPublic = (d) => d && ({
  id: d.id, name: d.name, phone: d.phone, plate: d.plate, zone: d.zone,
  credits: d.credits, available: !!d.available,
});

async function api(req, res, url) {
  const p = url.pathname;
  const method = req.method;
  const body = method === 'POST' ? await readBody(req) : {};

  // ---------- الراكب ----------
  if (p === '/api/zones') return send(res, 200, { zones: ZONES, fare: FARE });

  if (p === '/api/ride' && method === 'POST') {
    const phone = cleanPhone(body.phone);
    const name = String(body.name || '').trim().slice(0, 60);
    const zone = ZONES.includes(body.zone) ? body.zone : null;
    const destination = String(body.destination || '').trim().slice(0, 120);
    const pickupText = String(body.pickup_text || '').trim().slice(0, 120);
    if (!validPhone(phone)) return send(res, 400, { error: 'اكتب رقم موبايل صحيح (11 رقم يبدأ بـ 01)' });
    if (!zone) return send(res, 400, { error: 'اختار المنطقة اللي انت واقف فيها' });
    if (!destination) return send(res, 400, { error: 'اكتب رايح فين' });
    // إلغاء أي طلب قديم لسه معلّق لنفس الرقم
    db.prepare("UPDATE rides SET status='cancelled' WHERE passenger_phone=? AND status='pending'").run(phone);
    db.prepare('INSERT INTO passengers(name,phone,created_at) VALUES(?,?,?) ON CONFLICT(phone) DO UPDATE SET name=excluded.name')
      .run(name || null, phone, now());
    const r = db.prepare(`INSERT INTO rides(passenger_name,passenger_phone,pickup_zone,pickup_text,destination,out_of_town,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(name || null, phone, zone, pickupText || null, destination, body.out_of_town ? 1 : 0, now());
    const driversInZone = db.prepare('SELECT COUNT(*) c FROM drivers WHERE available=1 AND zone=?').get(zone).c;
    return send(res, 200, { ride_id: Number(r.lastInsertRowid), fare: FARE, drivers_in_zone: driversInZone });
  }

  const rideMatch = p.match(/^\/api\/ride\/(\d+)$/);
  if (rideMatch && method === 'GET') {
    const phone = cleanPhone(url.searchParams.get('phone'));
    const ride = db.prepare('SELECT * FROM rides WHERE id=?').get(Number(rideMatch[1]));
    if (!ride || ride.passenger_phone !== phone) return send(res, 404, { error: 'الطلب مش موجود' });
    let driver = null;
    if (ride.driver_id && (ride.status === 'accepted' || ride.status === 'completed')) {
      const d = db.prepare('SELECT * FROM drivers WHERE id=?').get(ride.driver_id);
      if (d) driver = { name: d.name, phone: d.phone, plate: d.plate };
    }
    return send(res, 200, {
      status: ride.status, fare: FARE, out_of_town: !!ride.out_of_town,
      pickup_zone: ride.pickup_zone, destination: ride.destination, driver,
      waiting_seconds: Math.floor((now() - ride.created_at) / 1000),
    });
  }
  const cancelMatch = p.match(/^\/api\/ride\/(\d+)\/cancel$/);
  if (cancelMatch && method === 'POST') {
    const phone = cleanPhone(body.phone);
    db.prepare("UPDATE rides SET status='cancelled' WHERE id=? AND passenger_phone=? AND status='pending'")
      .run(Number(cancelMatch[1]), phone);
    return send(res, 200, { ok: true });
  }

  // ---------- السواق ----------
  if (p === '/api/driver/register' && method === 'POST') {
    const phone = cleanPhone(body.phone);
    const name = String(body.name || '').trim().slice(0, 60);
    const plate = String(body.plate || '').trim().slice(0, 30);
    const pin = String(body.pin || '');
    if (!name) return send(res, 400, { error: 'اكتب اسمك' });
    if (!validPhone(phone)) return send(res, 400, { error: 'اكتب رقم موبايل صحيح (11 رقم يبدأ بـ 01)' });
    if (!plate) return send(res, 400, { error: 'اكتب نمرة العربية' });
    if (!ZONES.includes(body.zone)) return send(res, 400, { error: 'اختار منطقتك' });
    if (!/^[0-9]{4,6}$/.test(pin)) return send(res, 400, { error: 'الرقم السري من 4 لـ 6 أرقام' });
    if (db.prepare('SELECT id FROM drivers WHERE phone=?').get(phone))
      return send(res, 400, { error: 'الرقم ده مسجل قبل كده، اعمل تسجيل دخول' });
    const salt = crypto.randomBytes(8).toString('hex');
    const r = db.prepare(`INSERT INTO drivers(name,phone,plate,zone,pin_hash,salt,credits,available,created_at)
      VALUES(?,?,?,?,?,?,?,1,?)`).run(name, phone, plate, body.zone, hashPin(pin, salt), salt, TRIAL_CREDITS, now());
    const id = Number(r.lastInsertRowid);
    db.prepare('INSERT INTO wallet_tx(driver_id,amount,type,note,created_at) VALUES(?,?,?,?,?)')
      .run(id, TRIAL_CREDITS, 'trial', 'رحلات تجريبية مجانية', now());
    const d = db.prepare('SELECT * FROM drivers WHERE id=?').get(id);
    return send(res, 200, { token: newToken('driver', id), driver: driverPublic(d) });
  }

  if (p === '/api/driver/login' && method === 'POST') {
    const phone = cleanPhone(body.phone);
    const d = db.prepare('SELECT * FROM drivers WHERE phone=?').get(phone);
    if (!d || hashPin(String(body.pin || ''), d.salt) !== d.pin_hash)
      return send(res, 401, { error: 'رقم الموبايل أو الرقم السري غلط' });
    return send(res, 200, { token: newToken('driver', d.id), driver: driverPublic(d) });
  }

  if (p.startsWith('/api/driver/')) {
    const s = sessionOf(req);
    if (!s || s.kind !== 'driver') return send(res, 401, { error: 'سجّل دخول الأول' });
    const me = db.prepare('SELECT * FROM drivers WHERE id=?').get(s.ref_id);
    if (!me) return send(res, 401, { error: 'الحساب مش موجود' });

    if (p === '/api/driver/me') return send(res, 200, { driver: driverPublic(me) });

    if (p === '/api/driver/availability' && method === 'POST') {
      const avail = body.available ? 1 : 0;
      const zone = ZONES.includes(body.zone) ? body.zone : me.zone;
      db.prepare('UPDATE drivers SET available=?, zone=? WHERE id=?').run(avail, zone, me.id);
      return send(res, 200, { driver: driverPublic(db.prepare('SELECT * FROM drivers WHERE id=?').get(me.id)) });
    }

    if (p === '/api/driver/requests') {
      // الطلبات المعلّقة: أول 30 ثانية لسواقين منطقة الراكب بس، بعدها للكل
      const cutoff = now() - ZONE_PRIORITY_MS;
      const rows = db.prepare(`SELECT * FROM rides WHERE status='pending'
        AND (created_at < ? OR pickup_zone = ?) ORDER BY created_at DESC LIMIT 20`).all(cutoff, me.zone);
      const requests = rows.map((r) => ({
        id: r.id, pickup_zone: r.pickup_zone, pickup_text: r.pickup_text,
        destination: r.destination, out_of_town: !!r.out_of_town,
        fare: FARE, same_zone: r.pickup_zone === me.zone,
        waiting_seconds: Math.floor((now() - r.created_at) / 1000),
      }));
      const active = db.prepare("SELECT * FROM rides WHERE driver_id=? AND status='accepted' ORDER BY accepted_at DESC LIMIT 1").get(me.id);
      return send(res, 200, {
        driver: driverPublic(me), requests,
        active_ride: active ? {
          id: active.id, passenger_name: active.passenger_name, passenger_phone: active.passenger_phone,
          pickup_zone: active.pickup_zone, pickup_text: active.pickup_text,
          destination: active.destination, out_of_town: !!active.out_of_town, fare: FARE,
        } : null,
      });
    }

    const acceptMatch = p.match(/^\/api\/driver\/accept\/(\d+)$/);
    if (acceptMatch && method === 'POST') {
      if (!me.available) return send(res, 400, { error: 'فعّل زر «متاح» الأول' });
      if (me.credits < RIDE_FEE) return send(res, 400, { error: 'رصيدك خلص، اشحن رصيد رحلات عشان تكمل' });
      const rideId = Number(acceptMatch[1]);
      const ride = db.prepare('SELECT * FROM rides WHERE id=?').get(rideId);
      if (!ride || ride.status !== 'pending') return send(res, 400, { error: 'الرحلة دي اتاخدت خلاص' });
      if (now() - ride.created_at < ZONE_PRIORITY_MS && ride.pickup_zone !== me.zone)
        return send(res, 400, { error: 'الطلب ده لسواقين منطقة الراكب في أول 30 ثانية' });
      // قبول ذرّي: أول سواق بس هو اللي ياخدها
      const upd = db.prepare("UPDATE rides SET status='accepted', driver_id=?, accepted_at=? WHERE id=? AND status='pending'")
        .run(me.id, now(), rideId);
      if (Number(upd.changes) === 0) return send(res, 400, { error: 'الرحلة دي اتاخدت خلاص' });
      db.prepare('UPDATE drivers SET credits=credits-? WHERE id=?').run(RIDE_FEE, me.id);
      db.prepare('INSERT INTO wallet_tx(driver_id,amount,type,note,created_at) VALUES(?,?,?,?,?)')
        .run(me.id, -RIDE_FEE, 'ride_fee', 'جنيه رحلة رقم ' + rideId, now());
      const fresh = db.prepare('SELECT * FROM rides WHERE id=?').get(rideId);
      return send(res, 200, {
        ok: true,
        ride: {
          id: fresh.id, passenger_name: fresh.passenger_name, passenger_phone: fresh.passenger_phone,
          pickup_zone: fresh.pickup_zone, pickup_text: fresh.pickup_text,
          destination: fresh.destination, out_of_town: !!fresh.out_of_town, fare: FARE,
        },
        driver: driverPublic(db.prepare('SELECT * FROM drivers WHERE id=?').get(me.id)),
      });
    }

    const completeMatch = p.match(/^\/api\/driver\/complete\/(\d+)$/);
    if (completeMatch && method === 'POST') {
      db.prepare("UPDATE rides SET status='completed', completed_at=? WHERE id=? AND driver_id=? AND status='accepted'")
        .run(now(), Number(completeMatch[1]), me.id);
      return send(res, 200, { ok: true });
    }
  }

  // ---------- الإدارة ----------
  if (p === '/api/admin/login' && method === 'POST') {
    if (String(body.password || '') !== ADMIN_PASSWORD) return send(res, 401, { error: 'كلمة السر غلط' });
    return send(res, 200, { token: newToken('admin', null) });
  }
  if (p.startsWith('/api/admin/')) {
    const s = sessionOf(req);
    if (!s || s.kind !== 'admin') return send(res, 401, { error: 'سجّل دخول الإدارة الأول' });

    if (p === '/api/admin/overview') {
      const q = '%' + String(url.searchParams.get('q') || '') + '%';
      const drivers = db.prepare(`SELECT d.*, (SELECT COUNT(*) FROM rides r WHERE r.driver_id=d.id AND r.status IN ('accepted','completed')) rides_count
        FROM drivers d WHERE d.name LIKE ? OR d.phone LIKE ? OR d.plate LIKE ? ORDER BY d.created_at DESC LIMIT 200`).all(q, q, q);
      const passengers = db.prepare(`SELECT ps.*, (SELECT COUNT(*) FROM rides r WHERE r.passenger_phone=ps.phone) rides_count
        FROM passengers ps WHERE ps.name LIKE ? OR ps.phone LIKE ? ORDER BY ps.created_at DESC LIMIT 200`).all(q, q);
      const rides = db.prepare(`SELECT r.*, d.name driver_name FROM rides r LEFT JOIN drivers d ON d.id=r.driver_id
        ORDER BY r.created_at DESC LIMIT 100`).all();
      const tx = db.prepare(`SELECT w.*, d.name driver_name FROM wallet_tx w JOIN drivers d ON d.id=w.driver_id
        ORDER BY w.created_at DESC LIMIT 100`).all();
      const stats = {
        drivers: db.prepare('SELECT COUNT(*) c FROM drivers').get().c,
        drivers_available: db.prepare('SELECT COUNT(*) c FROM drivers WHERE available=1').get().c,
        passengers: db.prepare('SELECT COUNT(*) c FROM passengers').get().c,
        rides_total: db.prepare('SELECT COUNT(*) c FROM rides').get().c,
        rides_today: db.prepare('SELECT COUNT(*) c FROM rides WHERE created_at > ?').get(now() - 86400000).c,
        income_total: db.prepare("SELECT COALESCE(SUM(amount),0) s FROM wallet_tx WHERE type='topup'").get().s,
        fees_collected: db.prepare("SELECT COALESCE(-SUM(amount),0) s FROM wallet_tx WHERE type='ride_fee'").get().s,
      };
      return send(res, 200, {
        stats,
        drivers: drivers.map((d) => ({ ...driverPublic(d), rides_count: d.rides_count, created_at: d.created_at })),
        passengers, rides, tx,
      });
    }
    if (p === '/api/admin/topup' && method === 'POST') {
      const driverId = Number(body.driver_id);
      const amount = Math.floor(Number(body.amount));
      if (!driverId || !amount || amount <= 0 || amount > 10000)
        return send(res, 400, { error: 'اكتب مبلغ شحن صحيح' });
      const d = db.prepare('SELECT * FROM drivers WHERE id=?').get(driverId);
      if (!d) return send(res, 404, { error: 'السواق مش موجود' });
      db.prepare('UPDATE drivers SET credits=credits+? WHERE id=?').run(amount, driverId);
      db.prepare('INSERT INTO wallet_tx(driver_id,amount,type,note,created_at) VALUES(?,?,?,?,?)')
        .run(driverId, amount, 'topup', String(body.note || 'شحن رصيد').slice(0, 80), now());
      return send(res, 200, { ok: true, driver: driverPublic(db.prepare('SELECT * FROM drivers WHERE id=?').get(driverId)) });
    }
  }

  return send(res, 404, { error: 'مش موجود' });
}

// ---------- تقديم ملفات الواجهة ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    let file = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.join(__dirname, 'public', path.normalize(file));
    if (!full.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    res.end(fs.readFileSync(full));
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'حصل خطأ، حاول تاني' });
  }
});
server.listen(PORT, () => console.log('تاكسي العريش شغال على بورت ' + PORT));
