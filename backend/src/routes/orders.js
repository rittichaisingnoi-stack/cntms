import { Router } from 'express';
import multer from 'multer';
import xlsx from 'xlsx';
import { supabase } from '../lib/supabase.js';
import { requireRole } from '../lib/auth.js';
import { autoAssignPending } from '../lib/areaRules.js';
import { toISODate, parseWorkbook, mergeItems } from '../lib/importExcel.js';
import { applySearch } from '../lib/search.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// บันทึกประวัติสถานะ (best-effort — ไม่ให้ล้ม request หลัก)
async function track(rg_no, status, action_by, extra = {}) {
  await supabase.from('order_tracking').insert({ rg_no, status, action_by, ...extra });
}

// บันทึกผู้กรอกวันที่ "แยกตามช่อง" — กันกรณีกรอกวันรับ+วันกลับคลังพร้อมกัน
//   จะได้ tracking ทั้ง received และ returned เพื่อให้ User RCV / User Return ในรายงานครบ
//   prev = order เดิมก่อน update (ใช้เช็คว่าช่องนี้เพิ่งถูกกรอกครั้งแรก)
async function trackDates(rg_no, action_by, prev, { received_date, returned_date }, note) {
  if (received_date && !prev.received_date) await track(rg_no, 'received', action_by, { note });
  if (returned_date && !prev.returned_date) await track(rg_no, 'returned', action_by, { note });
}

// ---- ปิดงานจากไฟล์ GR: ต้องมีวันที่ครบก่อน ----
// เงื่อนไขปิดงาน: ต้องมี received_date (วันรับสินค้า), returned_date (วันกลับคลัง) และ วันที่ WH RCV ครบทั้ง 3 รายการ
//   ถ้ายังไม่ครบ = คงสถานะเดิม แล้วพักวันปิดงานไว้ที่ gr_pending_completions
//   เมื่อ Vendor กรอกวันครบทีหลัง ระบบ apply ให้อัตโนมัติ (ไม่ต้อง upload ไฟล์ซ้ำ)
const datesComplete = (o) => Boolean(o?.received_date && o?.returned_date && (o?.gr_received_date || o?.completed_date));

// ปิดงาน/รับเข้าระบบ 1 ใบ จากข้อมูลปิดงาน c = { rg_no, doc_wh, completed_date, remark }
//   cur = แถวปัจจุบันใน rg_headers · คืน 'completed' | 'gr_received' | null (ไม่ได้ทำอะไร)
async function applyCompletion(cur, c, actionBy) {
  const remark = (c.remark || '').trim();
  const whDate = c.completed_date || cur.gr_received_date;
  const status = remark ? 'gr_received' : 'completed';
  const { error } = await supabase.from('rg_headers')
    .update({
      doc_wh: c.doc_wh, status, gr_remark: remark || null, updated_at: now(),
      gr_received_date: whDate,
      ...(remark ? {} : { completed_date: whDate }),
    })
    .eq('rg_no', c.rg_no);
  if (error) return null;
  const docNote = `Doc. WH ${c.doc_wh || '-'} · ${whDate || c.completed_date}`;
  await track(c.rg_no, 'gr_received', actionBy, {
    note: docNote + (remark ? ` · Remark: ${remark}` : ''),
  });
  if (status === 'completed') await track(c.rg_no, 'completed', actionBy, { note: docNote });
  return status;
}

// เรียกหลัง Vendor กรอกวันที่ — ถ้า RG นี้มีวันปิดงานค้างอยู่ และตอนนี้วันที่ครบแล้ว → ปิดให้เลย
//   best-effort: ตาราง gr_pending_completions ยังไม่มี (ยังไม่รัน gr_batch.sql) → เงียบไว้
async function applyPendingCompletion(rgNo) {
  try {
    const { data: p } = await supabase
      .from('gr_pending_completions').select('*').eq('rg_no', rgNo).maybeSingle();
    if (!p) return null;
    const { data: cur } = await supabase.from('rg_headers')
      .select('status, received_date, returned_date, gr_received_date').eq('rg_no', rgNo).maybeSingle();
    if (!cur || cur.status === 'completed') return null;
    const whDate = p.completed_date || cur.gr_received_date;
    if (!cur.received_date || !cur.returned_date || !whDate) return null;
    const status = await applyCompletion(cur, p, p.imported_by);
    if (status) await supabase.from('gr_pending_completions').delete().eq('rg_no', rgNo);
    return status;
  } catch { return null; }
}

async function loadOrder(rgNo) {
  const { data } = await supabase.from('rg_headers').select('*').eq('rg_no', rgNo).maybeSingle();
  return data;
}

const now = () => new Date().toISOString();

// ค้นหาออเดอร์ — ใช้ตัวกลางร่วมกับ Export (lib/search.js) ให้ผลลัพธ์ตรงกันเสมอ

// GET /api/orders — list ตาม role + filter (status, q) + paginate
router.get('/', async (req, res) => {
  const { role, id } = req.user;
  const { status, q, area } = req.query;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 20));

  let query = supabase.from('rg_headers').select('*', { count: 'exact' });
  // ขอบเขตข้อมูลตาม role: vendor เห็นเฉพาะงานตัวเอง; gr/supervisor/admin เห็นหมด
  if (role === 'vendor') query = query.eq('vendor_id', id);

  // status รับได้ทั้งค่าเดียว และหลายค่าคั่นด้วย comma (เช่น returned,gr_received)
  if (status) {
    const list = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    query = list.length > 1 ? query.in('status', list) : query.eq('status', list[0] || status);
  }
  if (area && area.trim()) query = query.ilike('area', `%${area.trim()}%`);
  query = applySearch(query, q); // ค้นหาหลายค่า (comma=OR, เว้นวรรค=AND) ในหลายคอลัมน์
  query = query.order('status_rank', { ascending: true }).order('rg_no', { ascending: true });
  query = query.range((page - 1) * pageSize, page * pageSize - 1);

  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ data: await withVendorNotes(data), page, pageSize, total: count ?? 0 });
});

// แนบหมวด+เหตุผลของ vendor เข้าไปในแต่ละออเดอร์ (o.vendor_notes = [{category, reason}])
// best-effort — ถ้ายังไม่ได้รัน vendor_notes.sql ก็คืนออเดอร์เดิมพร้อม list ว่าง
async function withVendorNotes(rows) {
  const list = rows || [];
  if (!list.length) return list;
  const { data: notes } = await supabase
    .from('rg_vendor_notes').select('rg_no, category, reason, return_qty, unit')
    .in('rg_no', list.map((o) => o.rg_no)).order('id', { ascending: true });
  const byRg = new Map();
  for (const n of notes || []) {
    if (!byRg.has(n.rg_no)) byRg.set(n.rg_no, []);
    byRg.get(n.rg_no).push({ category: n.category, reason: n.reason, return_qty: n.return_qty, unit: n.unit });
  }
  return list.map((o) => ({ ...o, vendor_notes: byRg.get(o.rg_no) || [] }));
}

// GET /api/orders/:rgNo/tracking — ประวัติสถานะ
router.get('/:rgNo/tracking', async (req, res) => {
  const { data, error } = await supabase
    .from('order_tracking')
    .select('*, users:action_by(display_name, role)')
    .eq('rg_no', req.params.rgNo)
    .order('created_at', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

// GET /api/orders/unassigned  (supervisor) — ออเดอร์รอจัดพื้นที่ (ยังไม่มี Vendor)
router.get('/unassigned', requireRole('supervisor'), async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize) || 50));
  let query = supabase.from('rg_headers').select('*', { count: 'exact' }).eq('status', 'pending');
  query = applySearch(query, req.query.q); // ค้นหาหลายค่าเหมือนหน้า list
  query = query.order('rg_date', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);
  const { data, error, count } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json({ data, page, pageSize, total: count ?? 0 });
});

// POST /api/orders/auto-assign  (supervisor) — Re-assign: จับคู่ order pending ทั้งหมดตามกติกาปัจจุบัน
router.post('/auto-assign', requireRole('supervisor'), async (req, res) => {
  try {
    const r = await autoAssignPending({ actionBy: req.user.id });
    res.json({ assigned: r.assigned, waiting: r.waiting, new_shops: r.newShops, new_shops_total: r.newShopsTotal });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// เปลี่ยน Vendor ของ order ที่ "เลยขั้น pending มาแล้ว" ต้องคงสถานะ + assigned_at เดิมไว้
//   ถ้า reset assigned_at ใหม่ KPI ช่วง 1 (รับสินค้า − มอบหมาย) จะเพี้ยนย้อนหลังทันที
//   pending → ถือเป็นการมอบหมายครั้งแรก จึงเลื่อนสถานะ + ประทับวันมอบหมาย
// สินค้าเข้าคลังแล้ว (gr_received) หรือปิดงานแล้ว — งานของ Vendor จบไปแล้ว ห้ามเปลี่ยน
const REASSIGNABLE = ['pending', 'assigned_vendor', 'received', 'returned'];
function assignPatch(order, vendor_id, adminId) {
  const first = order.status === 'pending';
  return {
    vendor_id,
    admin_id: adminId,
    ...(first ? { status: 'assigned_vendor', assigned_at: now() } : {}),
    updated_at: now(),
  };
}

// PUT /api/orders/bulk-assign-vendor  (supervisor) — assign มือ / เปลี่ยน Vendor
//   { rg_nos: [...], vendor_id }
router.put('/bulk-assign-vendor', requireRole('supervisor'), async (req, res) => {
  const { rg_nos, vendor_id } = req.body || {};
  if (!Array.isArray(rg_nos) || !rg_nos.length) return res.status(400).json({ error: 'กรุณาเลือกออเดอร์' });
  if (!vendor_id) return res.status(400).json({ error: 'กรุณาเลือก Vendor' });

  const { data: valid, error: se } = await supabase
    .from('rg_headers').select('rg_no, status, vendor_id').in('rg_no', rg_nos).in('status', REASSIGNABLE);
  if (se) return res.status(500).json({ error: se.message });
  // ตัดใบที่เป็น Vendor เดิมอยู่แล้วออก — ไม่ต้องเขียนทับ/ไม่ต้องบันทึกประวัติซ้ำ
  const targets = (valid || []).filter((r) => r.vendor_id !== vendor_id);
  const skipped = rg_nos.length - targets.length;
  if (!targets.length) return res.json({ assigned: 0, skipped });

  // สถานะต่างกันต้อง patch ต่างกัน — แยกเป็น 2 กลุ่ม (pending = มอบหมายครั้งแรก / ที่เหลือ = เปลี่ยน Vendor)
  const firstTime = targets.filter((r) => r.status === 'pending').map((r) => r.rg_no);
  const changing = targets.filter((r) => r.status !== 'pending').map((r) => r.rg_no);

  if (firstTime.length) {
    const { error } = await supabase.from('rg_headers')
      .update(assignPatch({ status: 'pending' }, vendor_id, req.user.id)).in('rg_no', firstTime);
    if (error) return res.status(500).json({ error: error.message });
  }
  if (changing.length) {
    const { error } = await supabase.from('rg_headers')
      .update(assignPatch({ status: 'assigned_vendor' }, vendor_id, req.user.id)).in('rg_no', changing);
    if (error) return res.status(500).json({ error: error.message });
  }

  await supabase.from('order_tracking').insert([
    ...firstTime.map((rg_no) => ({ rg_no, status: 'assigned_vendor', action_by: req.user.id, note: 'assign มือ' })),
    ...changing.map((rg_no) => {
      const prev = targets.find((t) => t.rg_no === rg_no);
      return { rg_no, status: prev.status, action_by: req.user.id, note: 'เปลี่ยน Vendor' };
    }),
  ]);
  res.json({ assigned: targets.length, skipped });
});

// PUT /api/orders/:rgNo/assign-vendor  (supervisor) — { vendor_id } · assign มือ / เปลี่ยน Vendor รายใบ
router.put('/:rgNo/assign-vendor', requireRole('supervisor'), async (req, res) => {
  const { vendor_id } = req.body || {};
  if (!vendor_id) return res.status(400).json({ error: 'กรุณาเลือก Vendor' });
  const order = await loadOrder(req.params.rgNo);
  if (!order) return res.status(404).json({ error: 'ไม่พบ Order' });
  if (!REASSIGNABLE.includes(order.status)) return res.status(400).json({ error: 'งานปิดแล้ว เปลี่ยน Vendor ไม่ได้' });
  if (order.vendor_id === vendor_id) return res.json({ ok: true, unchanged: true });

  const { error } = await supabase
    .from('rg_headers')
    .update(assignPatch(order, vendor_id, req.user.id))
    .eq('rg_no', req.params.rgNo);
  if (error) return res.status(500).json({ error: error.message });
  await track(req.params.rgNo, order.status === 'pending' ? 'assigned_vendor' : order.status,
    req.user.id, { note: order.status === 'pending' ? 'assign มือ' : 'เปลี่ยน Vendor' });
  res.json({ ok: true });
});

// ---- Vendor: กรอกวันที่รับสินค้าจริง / วันนำสินค้ากลับคืนคลังจริง ----

// สถานะหลัง vendor อัปเดตวันที่ — ปิดงานแล้วห้ามแก้
//   ถ้า GR รับเข้าระบบไปแล้ว (gr_received) ห้ามถอยสถานะกลับมาเป็น returned/received
//   ไม่งั้นแก้วันที่ทีเดียวงานจะหลุดออกจากคิวของ GR และ Remark ค้างอยู่โดยไม่มีใครเห็น
function vendorStatus(order, { received_date, returned_date }) {
  if (order.status === 'gr_received') return order.status;
  const rec = received_date ?? order.received_date;
  const ret = returned_date ?? order.returned_date;
  if (ret) return 'returned';
  if (rec) return 'received';
  return order.status;
}

// วันนี้ตามเวลาไทย (UTC+7) — กันเคสเซิร์ฟเวอร์อยู่คนละ timezone แล้วตัดวันเร็ว/ช้าไป
const todayTH = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);

function isValidDateStr(d) {
  if (!d) return true;
  const s = String(d).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const y = parseInt(s.slice(0, 4), 10);
  if (y < 2020 || y > 2035) return false;
  const dt = new Date(s);
  return !isNaN(dt.getTime());
}

// ตรวจลำดับวันที่ให้สมเหตุสมผล — ผสมค่าใหม่ที่กำลังบันทึกกับค่าเดิมในฐานข้อมูล
//   กติกา: กลับคลัง ≥ รับสินค้า (เท่ากันได้) · ห้ามกรอกวันล่วงหน้า (ทำเสร็จแล้วค่อยกรอก)
//   ไม่บังคับ "รับสินค้า ≥ วันมอบหมาย" — Vendor คีย์ย้อนหลังได้
//     เพราะของจริงมักไปรับก่อน แล้วออเดอร์เพิ่งถูก upload/มอบหมายเข้าระบบทีหลัง
//     (KPI ช่วง 1 จะติดลบได้ในเคสนี้ ถือว่าปกติ = ทำงานก่อนออเดอร์เข้าระบบ)
//   คืนข้อความ error ถ้าผิดกติกา · คืน null ถ้าผ่าน
function dateOrderError(order, { received_date, returned_date }) {
  const day = (d) => (d ? String(d).slice(0, 10) : null); // เทียบเฉพาะวันที่ (yyyy-mm-dd)

  // ตรวจสอบรูปแบบและช่วงปี ค.ศ.
  if (received_date && !isValidDateStr(received_date)) {
    return `วันที่รับสินค้า (${received_date}) รูปแบบหรือปีไม่ถูกต้อง (ต้องเป็นปี ค.ศ. ระหว่าง 2020 ถึงปัจจุบัน)`;
  }
  if (returned_date && !isValidDateStr(returned_date)) {
    return `วันกลับคลัง (${returned_date}) รูปแบบหรือปีไม่ถูกต้อง (ต้องเป็นปี ค.ศ. ระหว่าง 2020 ถึงปัจจุบัน)`;
  }

  // ห้ามวันอนาคต — ตรวจเฉพาะค่าที่กรอกเข้ามารอบนี้ (ค่าเดิมใน DB ไม่ตรวจ ไม่งั้นแก้อะไรไม่ได้เลย)
  const today = todayTH();
  const newRec = day(received_date);
  if (newRec && newRec > today) return `วันที่รับสินค้า (${newRec}) เป็นวันล่วงหน้า — กรอกได้เมื่อทำเสร็จแล้ว`;
  // วันกลับคลัง: ใส่วันล่วงหน้าได้ (นัดหมายรอบรถ) ขอแค่ไม่น้อยกว่าวันที่รับ

  const rec = day(received_date ?? order.received_date);
  const ret = day(returned_date ?? order.returned_date);
  if (ret && rec && ret < rec) return `วันกลับคลัง (${ret}) ก่อนวันรับสินค้า (${rec})`;
  return null;
}

// PUT /api/orders/:rgNo/vendor-dates  (vendor) — { received_date?, returned_date?, plan_pickup_date? }
router.put('/:rgNo/vendor-dates', requireRole('vendor'), async (req, res) => {
  const order = await loadOrder(req.params.rgNo);
  if (!order) return res.status(404).json({ error: 'ไม่พบ Order' });
  if (req.user.role === 'vendor' && order.vendor_id !== req.user.id) return res.status(403).json({ error: 'ไม่ใช่งานของคุณ' });
  if (order.status === 'completed') return res.status(400).json({ error: 'งานปิดแล้ว แก้วันที่ไม่ได้' });

  const { received_date, returned_date, plan_pickup_date } = req.body || {};
  if (!received_date && !returned_date && !plan_pickup_date) return res.status(400).json({ error: 'กรุณากรอกวันที่' });

  // สิทธิ์: ถ้ามีแผนนัดเข้ารับอยู่แล้ว Vendor จะแก้ไขไม่ได้
  if (plan_pickup_date && order.plan_pickup_date && order.plan_pickup_date !== plan_pickup_date) {
    return res.status(400).json({ error: 'แผนนัดเข้ารับ มีการกำหนดไว้แล้ว ไม่สามารถแก้ไขได้' });
  }

  const derr = dateOrderError(order, { received_date, returned_date });
  if (derr) return res.status(400).json({ error: derr });
  const patch = { updated_at: now() };
  if (received_date) patch.received_date = received_date;
  if (returned_date) patch.returned_date = returned_date;
  if (plan_pickup_date && !order.plan_pickup_date) {
    patch.plan_pickup_date = plan_pickup_date;
    try {
      const { loadReturnRules, resolveReturnRule, addDaysToDate } = await import('../lib/slaRules.js');
      const retRules = await loadReturnRules();
      const rRule = resolveReturnRule(order, retRules);
      if (rRule && rRule.days != null && !order.plan_return_date) {
        patch.plan_return_date = addDaysToDate(plan_pickup_date, rRule.days);
      }
    } catch {}
  }
  patch.status = vendorStatus(order, patch);

  let { error } = await supabase.from('rg_headers').update(patch)
    .eq('rg_no', req.params.rgNo).neq('status', 'completed');
  if (error && error.code === '42703') {
    delete patch.plan_pickup_date;
    delete patch.plan_return_date;
    ({ error } = await supabase.from('rg_headers').update(patch)
      .eq('rg_no', req.params.rgNo).neq('status', 'completed'));
  }
  if (error) return res.status(500).json({ error: error.message });
  await trackDates(req.params.rgNo, req.user.id, order, { received_date, returned_date },
    [plan_pickup_date && `แผนเข้ารับ ${plan_pickup_date}`, received_date && `รับ ${received_date}`, returned_date && `กลับคลัง ${returned_date}`].filter(Boolean).join(' · '));
  // วันที่ครบแล้ว + มีวันปิดงานค้างจากไฟล์ GR → ปิดให้อัตโนมัติ ไม่ต้อง upload ซ้ำ
  const auto = await applyPendingCompletion(req.params.rgNo);
  res.json({ ok: true, auto_completed: auto });
});

// PUT /api/orders/bulk-vendor-dates  (vendor) — { rg_nos, received_date?, returned_date?, plan_pickup_date? }
router.put('/bulk-vendor-dates', requireRole('vendor'), async (req, res) => {
  const { rg_nos, received_date, returned_date, plan_pickup_date } = req.body || {};
  if (!Array.isArray(rg_nos) || !rg_nos.length) return res.status(400).json({ error: 'กรุณาเลือกออเดอร์' });
  if (!received_date && !returned_date && !plan_pickup_date) return res.status(400).json({ error: 'กรุณากรอกวันที่' });

  let sel = supabase.from('rg_headers').select('rg_no, status, assigned_at, received_date, returned_date, plan_pickup_date, plan_return_date, sold_to, sold_to_code, zone, province').in('rg_no', rg_nos);
  if (req.user.role === 'vendor') sel = sel.eq('vendor_id', req.user.id);
  const { data: targets, error: se } = await sel;
  if (se) return res.status(500).json({ error: se.message });
  const list = (targets || []).filter((t) => t.status !== 'completed');
  const locked = (targets || []).length - list.length;
  if (!list.length) return res.status(400).json({ error: locked ? 'งานที่เลือกปิดแล้ว แก้วันที่ไม่ได้' : 'ไม่พบออเดอร์ของคุณตามที่เลือก' });

  let retRules = [];
  if (plan_pickup_date) {
    try {
      const { loadReturnRules } = await import('../lib/slaRules.js');
      retRules = await loadReturnRules();
    } catch {}
  }

  let updated = 0, autoClosed = 0;
  const badDates = []; // RG ที่วันที่ผิดลำดับ — ข้ามแล้วแจ้งกลับ
  for (const t of list) {
    const derr = dateOrderError(t, { received_date, returned_date });
    if (derr) { badDates.push(`${t.rg_no} (${derr})`); continue; }
    const patch = { updated_at: now() };
    if (received_date) patch.received_date = received_date;
    if (returned_date) patch.returned_date = returned_date;
    // ถ้าคีย์แผนนัดเข้ารับ และออเดอร์นี้ยังไม่มี ให้ตั้งค่า
    if (plan_pickup_date && !t.plan_pickup_date) {
      patch.plan_pickup_date = plan_pickup_date;
      try {
        const { resolveReturnRule, addDaysToDate } = await import('../lib/slaRules.js');
        const rRule = resolveReturnRule(t, retRules);
        if (rRule && rRule.days != null && !t.plan_return_date) {
          patch.plan_return_date = addDaysToDate(plan_pickup_date, rRule.days);
        }
      } catch {}
    }
    patch.status = vendorStatus(t, patch);
    let { error } = await supabase.from('rg_headers').update(patch)
      .eq('rg_no', t.rg_no).neq('status', 'completed');
    if (error && error.code === '42703') {
      delete patch.plan_pickup_date;
      delete patch.plan_return_date;
      ({ error } = await supabase.from('rg_headers').update(patch)
        .eq('rg_no', t.rg_no).neq('status', 'completed'));
    }
    if (!error) {
      updated++;
      await trackDates(t.rg_no, req.user.id, t, { received_date, returned_date }, 'bulk');
      if (await applyPendingCompletion(t.rg_no)) autoClosed++;
    }
  }
  res.json({ updated, locked, bad_dates: badDates, auto_completed: autoClosed });
});

// PUT /api/orders/bulk-vendor-notes  (vendor) — { rg_nos, rows:[{category,reason,return_qty,unit}] }
//   แทนที่หมวด/เหตุผล ทั้งชุดของทุกออเดอร์ที่เลือก (เหตุผลบังคับเฉพาะหมวด "อื่นๆ")
//   จำนวน/หน่วยที่ไม่กรอกมา = ถือว่าตรง คงค่าเดิมของแต่ละออเดอร์ไว้
router.put('/bulk-vendor-notes', requireRole('vendor'), async (req, res) => {
  const { rg_nos } = req.body || {};
  if (!Array.isArray(rg_nos) || !rg_nos.length) return res.status(400).json({ error: 'กรุณาเลือกออเดอร์' });
  const { rows, error: ve } = cleanNotes(req.body?.rows);
  if (ve) return res.status(400).json({ error: ve });
  if (!rows.length) return res.status(400).json({ error: 'กรุณาเลือกหมวด' });

  // เฉพาะงานของ vendor นี้
  let sel = supabase.from('rg_headers').select('rg_no').in('rg_no', rg_nos);
  if (req.user.role === 'vendor') sel = sel.eq('vendor_id', req.user.id);
  const { data: targets, error: se } = await sel;
  if (se) return res.status(500).json({ error: se.message });
  const mine = (targets || []).map((t) => t.rg_no);
  const notMine = rg_nos.length - mine.length;
  if (!mine.length) return res.status(400).json({ error: 'ไม่พบออเดอร์ของคุณตามที่เลือก' });

  // ค่าเดิมของจำนวน/หน่วย — ช่องที่เว้นว่างถือว่าตรง คงค่าเดิมของแต่ละออเดอร์ไว้
  const prevQty = new Map();   // `${rg_no}|${category}` -> { return_qty, unit }
  const { data: olds } = await supabase
    .from('rg_vendor_notes').select('rg_no, category, return_qty, unit').in('rg_no', mine);
  for (const p of olds || []) {
    const k = `${p.rg_no}|${p.category}`;
    if (!prevQty.has(k)) prevQty.set(k, { return_qty: p.return_qty, unit: p.unit });
  }

  let updated = 0, saved = 0, insertErr = null;
  for (const rgNo of mine) {
    await supabase.from('rg_vendor_notes').delete().eq('rg_no', rgNo);
    const payload = rows.map((n) => {
      const prev = prevQty.get(`${rgNo}|${n.category}`) || {};
      return {
        rg_no: rgNo, created_by: req.user.id,
        category: n.category, reason: n.reason,
        return_qty: 'return_qty' in n ? n.return_qty : (prev.return_qty ?? null),
        unit: 'unit' in n ? n.unit : (prev.unit ?? null),
      };
    });
    const { error } = await supabase.from('rg_vendor_notes').insert(payload);
    if (error) { insertErr = error; continue; }
    saved += rows.length; updated++;
  }
  // ไม่มีรายการไหนบันทึกได้เลย (เช่น ยังไม่ได้รัน vendor_notes.sql) — แจ้ง error แทนที่จะเงียบ
  if (!updated && insertErr) return res.status(500).json({ error: insertErr.message });
  res.json({ updated, saved, not_mine: notMine });
});

// GET /api/orders/vendor-template  (vendor, supervisor, admin) — ไฟล์เดียว: วันที่รับ/กลับคลัง + หมวด/เหตุผล + แผนนัดเข้ารับ
//   1 ออเดอร์ = อย่างน้อย 1 แถว (แตกแถวตามจำนวนหมวด) · วันที่ใส่เฉพาะแถวแรกของแต่ละ RG
//   เคารพ filter ตามหน้าจอ (สถานะ + พื้นที่ + ค้นหา)
router.get('/vendor-template', requireRole('vendor', 'supervisor', 'admin'), async (req, res) => {
  const heads = [];
  let from = 0;
  const pageSize = 1000;
  while (true) {
    let q = supabase.from('rg_headers').select('*');
    if (req.user.role === 'vendor') q = q.eq('vendor_id', req.user.id);
    if (req.query.status) q = q.eq('status', req.query.status);
    if (req.query.area) q = q.ilike('area', `%${req.query.area.trim()}%`);
    q = applySearch(q, req.query.q);
    const { data: pageData, error } = await q.order('rg_no', { ascending: true }).range(from, from + pageSize - 1);
    if (error) return res.status(500).json({ error: error.message });
    if (!pageData || !pageData.length) break;
    heads.push(...pageData);
    if (pageData.length < pageSize) break;
    from += pageSize;
  }

  const rgNos = heads.map((h) => h.rg_no);
  const notesByRg = new Map();
  if (rgNos.length) {
    for (let i = 0; i < rgNos.length; i += 150) {
      const chunk = rgNos.slice(i, i + 150);
      const { data: notes, error: notesError } = await supabase
        .from('rg_vendor_notes').select('rg_no, category, reason, return_qty, unit')
        .in('rg_no', chunk).order('id', { ascending: true });
      if (notesError) return res.status(500).json({ error: notesError.message });
      for (const n of notes || []) {
        if (!notesByRg.has(n.rg_no)) notesByRg.set(n.rg_no, []);
        notesByRg.get(n.rg_no).push(n);
      }
    }
  }

  const fmt = (d) => (d ? String(d).slice(0, 10).split('-').reverse().join('/') : '');
  const rows = [];
  for (const h of heads || []) {
    const ns = notesByRg.get(h.rg_no) || [{ category: '', reason: '', return_qty: '', unit: '' }];
    ns.forEach((n, i) => rows.push({
      'เลขที่ RG': h.rg_no,
      'สถานะ': h.status,
      'ร้านค้า': h.sold_to_name,
      'อำเภอ': h.district,
      'จังหวัด': h.province,
      'กล่อง': h.qty_boxes,
      'ชิ้น': h.qty_pieces,
      'วันที่พิมพ์': i === 0 ? fmt(h.rg_date) : '',
      'มอบหมาย': i === 0 ? fmt(h.assigned_at) : '',
      // วันที่ใส่เฉพาะแถวแรกของแต่ละออเดอร์ (แถวถัดไปเว้นว่าง)
      'แผนนัดเข้ารับ (dd/mm/yyyy)': i === 0 ? fmt(h.plan_pickup_date) : '',
      'วันที่รับสินค้า (dd/mm/yyyy)': i === 0 ? fmt(h.received_date) : '',
      'วันที่กลับคลัง (dd/mm/yyyy)': i === 0 ? fmt(h.returned_date) : '',
      'หมวด': n.category,
      'เหตุผล': n.reason,
      'จำนวนที่รับคืน': n.return_qty ?? '',
      'หน่วย': n.unit || '',
    }));
  }
  const ws = xlsx.utils.json_to_sheet(rows.length ? rows : [{
    'เลขที่ RG': '', 'สถานะ': '', 'ร้านค้า': '', 'อำเภอ': '', 'จังหวัด': '',
    'กล่อง': '', 'ชิ้น': '',
    'วันที่พิมพ์': '', 'มอบหมาย': '',
    'แผนนัดเข้ารับ (dd/mm/yyyy)': '',
    'วันที่รับสินค้า (dd/mm/yyyy)': '',
    'วันที่กลับคลัง (dd/mm/yyyy)': '', 'หมวด': '', 'เหตุผล': '',
    'จำนวนที่รับคืน': '', 'หน่วย': '',
  }]);
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, 'MyJobs');
  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="vendor-template.xlsx"');
  res.end(buf);
});

// POST /api/orders/vendor-import  (vendor, supervisor, admin) — ไฟล์เดียว: อัปเดตวันที่ + แทนที่หมวด/เหตุผล
router.post('/vendor-import', requireRole('vendor', 'supervisor', 'admin'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ไม่พบไฟล์ (field name ต้องเป็น "file")' });
  let rows;
  try {
    const wb = xlsx.read(req.file.buffer, { type: 'buffer', cellDates: true });
    // raw:true + cellDates: วันที่มาเป็น Date/serial (ไม่กำกวมกับ locale) — หมวด/เหตุผล coerce เป็น string เองตอนอ่าน
    rows = xlsx.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', raw: true });
  } catch (e) {
    return res.status(400).json({ error: 'อ่านไฟล์ Excel ไม่ได้: ' + e.message });
  }

  const hi = rows.findIndex((r) => r.some((c) => /เลขที่ RG/i.test(String(c ?? ''))));
  if (hi < 0) return res.status(400).json({ error: 'ไม่พบหัวคอลัมน์ "เลขที่ RG" ในไฟล์' });
  const hdr = rows[hi].map((c) => String(c ?? ''));
  const cRg = hdr.findIndex((h) => /เลขที่ RG/i.test(h));
  const cPlan = hdr.findIndex((h) => /แผนนัดเข้ารับ|แผนเข้ารับ/i.test(h));
  const cRecv = hdr.findIndex((h) => /วันที่รับ/i.test(h));
  const cRet = hdr.findIndex((h) => /กลับคลัง|กลับคืน/i.test(h));
  const cCat = hdr.findIndex((h) => /หมวด/i.test(h));
  const cRea = hdr.findIndex((h) => /เหตุผล/i.test(h));
  const cQty = hdr.findIndex((h) => /จำนวนที่รับคืน/i.test(h));
  const cUnit = hdr.findIndex((h) => /^\s*หน่วย\s*$/i.test(h));
  if (cPlan < 0 && cRecv < 0 && cRet < 0 && cCat < 0 && cRea < 0) {
    return res.status(400).json({ error: 'ไม่พบหัวคอลัมน์วันที่ หรือ หมวด/เหตุผล ในไฟล์' });
  }

  // ดึงเฉพาะ order ที่มีในไฟล์ (แบ่ง query ทีละ 150 RG เพื่อไม่ให้เกิน limit ของ URL / PostgREST)
  const fileRgNos = [...new Set(
    rows.slice(hi + 1)
      .map((r) => String(r[cRg] ?? '').trim())
      .filter((rg) => /^\d{3}-\d{4}-\d{4,}$/.test(rg))
  )];
  const mine = [];
  for (let i = 0; i < fileRgNos.length; i += 150) {
    const chunk = fileRgNos.slice(i, i + 150);
    let sel = supabase
      .from('rg_headers')
      .select('rg_no, status, assigned_at, received_date, returned_date, plan_pickup_date, plan_return_date, sold_to, sold_to_code, zone, province')
      .in('rg_no', chunk);
    if (req.user.role === 'vendor') sel = sel.eq('vendor_id', req.user.id);
    const { data: chunkData, error: chunkErr } = await sel;
    if (chunkErr) return res.status(500).json({ error: chunkErr.message });
    if (chunkData) mine.push(...chunkData);
  }
  const mymap = new Map(mine.map((r) => [r.rg_no, r]));

  // เก็บวันที่ (ต่อ RG — เอาค่าที่กรอกล่าสุด) และแตกหมวดต่อ RG
  const dateByRg = new Map();       // rgNo -> { plan_pickup_date?, received_date?, returned_date? }
  const notesByRg = new Map();      // rgNo -> [{category, reason}]
  const seenNotes = new Set();      // RG ที่ปรากฏในไฟล์ (ใช้ตัดสินว่าจะแทนที่หมวด)
  let notMine = 0, badRow = 0;
  for (const r of rows.slice(hi + 1)) {
    const rgNo = String(r[cRg] ?? '').trim();
    if (!/^\d{3}-\d{4}-\d{4,}$/.test(rgNo)) continue;
    if (!mymap.has(rgNo)) { notMine++; continue; }

    // ---- วันที่ (ถ้ามีในแถวนี้) ----
    const plan_pickup_date = cPlan >= 0 ? toISODate(r[cPlan]) : null;
    const received_date = cRecv >= 0 ? toISODate(r[cRecv]) : null;
    const returned_date = cRet >= 0 ? toISODate(r[cRet]) : null;
    if (plan_pickup_date || received_date || returned_date) {
      const d = dateByRg.get(rgNo) || {};
      if (plan_pickup_date) d.plan_pickup_date = plan_pickup_date;
      if (received_date) d.received_date = received_date;
      if (returned_date) d.returned_date = returned_date;
      dateByRg.set(rgNo, d);
    }

    // ---- หมวด/เหตุผล ----
    if (cCat >= 0 || cRea >= 0) {
      seenNotes.add(rgNo);
      if (!notesByRg.has(rgNo)) notesByRg.set(rgNo, []);
      const category = cCat >= 0 ? String(r[cCat] ?? '').trim() : '';
      const reason = cRea >= 0 ? String(r[cRea] ?? '').trim() : '';
      const qtyRaw = cQty >= 0 ? String(r[cQty] ?? '').trim() : '';
      const unit = cUnit >= 0 ? String(r[cUnit] ?? '').trim() : '';
      if (!category && !reason && !qtyRaw && !unit) continue;  // แถวว่าง = ล้างหมวดของ RG นี้
      if (!category) { badRow++; continue; }                   // ไม่มีหมวด = ข้ามแถว
      if (category === 'อื่นๆ' && !reason) { badRow++; continue; }  // อื่นๆ ต้องมีเหตุผล
      // จำนวนต้องเป็นตัวเลข ≥ 0 (รองรับ 1,234) — ใส่ผิดรูปแบบ = ข้ามแถว
      let return_qty = null;
      if (qtyRaw) {
        const n = Number(qtyRaw.replace(/,/g, ''));
        if (!isFinite(n) || n < 0) { badRow++; continue; }
        return_qty = n;
      }
      // ไม่กรอกจำนวน/หน่วยมา = ถือว่าตรง ไม่ต้องอัปเดต — เก็บค่าเดิมไว้ (ดูตอน merge ด้านล่าง)
      const note = { category, reason };
      if (qtyRaw) note.return_qty = return_qty;
      if (unit) note.unit = unit;
      notesByRg.get(rgNo).push(note);
    }
  }

  // โหลด SLA return rules ล่วงหน้ากรณีมีแผนนัดเข้ารับ
  let retRules = [];
  const hasAnyPlan = [...dateByRg.values()].some((d) => d.plan_pickup_date);
  if (hasAnyPlan) {
    try {
      const { loadReturnRules } = await import('../lib/slaRules.js');
      retRules = await loadReturnRules();
    } catch {}
  }

  // ---- บันทึกวันที่ ----
  let updated = 0, skipped = 0, locked = 0, autoClosed = 0;
  let planPickupUpdated = 0, planLocked = 0;
  const badDates = []; // RG ที่วันที่ผิดลำดับ — ข้ามแล้วแจ้งกลับ
  for (const [rgNo, d] of dateByRg) {
    const cur = mymap.get(rgNo);
    if (cur.status === 'completed') { locked++; continue; }         // ปิดงานแล้ว — แก้ไม่ได้
    const derr = dateOrderError(cur, { received_date: d.received_date, returned_date: d.returned_date });
    if (derr) { badDates.push(`${rgNo} (${derr})`); continue; }     // วันที่ผิดลำดับ — ข้าม
    const patch = { updated_at: now() };
    if (d.received_date) patch.received_date = d.received_date;
    if (d.returned_date) patch.returned_date = d.returned_date;

    const isSup = req.user.role === 'supervisor' || req.user.role === 'admin';
    // แผนนัดเข้ารับ:
    //   - vendor: แก้ไขได้เฉพาะใบที่ยังไม่มีแผนเข้ารับในระบบ
    //   - supervisor/admin: สามารถเพิ่ม หรือแก้ไขปรับเปลี่ยนค่าแผนเข้ารับได้
    if (d.plan_pickup_date) {
      if (cur.plan_pickup_date && !isSup) {
        if (cur.plan_pickup_date !== d.plan_pickup_date) planLocked++;
      } else if (!cur.plan_pickup_date || (isSup && cur.plan_pickup_date !== d.plan_pickup_date)) {
        patch.plan_pickup_date = d.plan_pickup_date;
        planPickupUpdated++;
        if (retRules.length && (!cur.plan_return_date || isSup)) {
          try {
            const { resolveReturnRule, addDaysToDate } = await import('../lib/slaRules.js');
            const rRule = resolveReturnRule(cur, retRules);
            if (rRule && rRule.days != null) {
              patch.plan_return_date = addDaysToDate(d.plan_pickup_date, rRule.days);
            }
          } catch {}
        }
      }
    }

    if (!patch.received_date && !patch.returned_date && !patch.plan_pickup_date) {
      skipped++;
      continue;
    }

    patch.status = vendorStatus(cur, patch);
    let { error } = await supabase.from('rg_headers').update(patch)
      .eq('rg_no', rgNo).neq('status', 'completed');
    if (error && error.code === '42703') {
      delete patch.plan_pickup_date;
      delete patch.plan_return_date;
      ({ error } = await supabase.from('rg_headers').update(patch)
        .eq('rg_no', rgNo).neq('status', 'completed'));
    }
    if (!error) {
      updated++;
      await trackDates(rgNo, req.user.id, cur, { received_date: d.received_date, returned_date: d.returned_date },
        [patch.plan_pickup_date && `แผนเข้ารับ ${patch.plan_pickup_date}`, d.received_date && `รับ ${d.received_date}`, d.returned_date && `กลับคลัง ${d.returned_date}`].filter(Boolean).join(' · ') || '(excel)');
      if (patch.plan_pickup_date && !d.received_date && !d.returned_date) {
        await track(rgNo, patch.status || cur.status, req.user.id, { note: `แผนเข้ารับ ${patch.plan_pickup_date} (excel)` });
      }
      // วันที่ครบแล้ว + มีวันปิดงานค้างจากไฟล์ GR → ปิดให้อัตโนมัติ
      if (await applyPendingCompletion(rgNo)) autoClosed++;
    }
  }

  // ---- แทนที่หมวด/เหตุผล (เฉพาะ RG ที่ปรากฏในไฟล์) ----
  // ค่าเดิมของจำนวน/หน่วย — ใช้เติมกรณีไฟล์ไม่ได้กรอกมา (ถือว่าตรง ไม่ต้องอัปเดต)
  const prevQty = new Map();   // `${rg_no}|${category}` -> { return_qty, unit }
  if (seenNotes.size) {
    const { data: olds } = await supabase
      .from('rg_vendor_notes').select('rg_no, category, return_qty, unit')
      .in('rg_no', [...seenNotes]);
    for (const p of olds || []) {
      const k = `${p.rg_no}|${p.category}`;
      if (!prevQty.has(k)) prevQty.set(k, { return_qty: p.return_qty, unit: p.unit });
    }
  }

  let notesUpdated = 0, notesSaved = 0;
  for (const rgNo of seenNotes) {
    const list = notesByRg.get(rgNo) || [];
    await supabase.from('rg_vendor_notes').delete().eq('rg_no', rgNo);
    if (list.length) {
      const payload = list.map((n) => {
        const prev = prevQty.get(`${rgNo}|${n.category}`) || {};
        return {
          rg_no: rgNo, created_by: req.user.id,
          category: n.category, reason: n.reason,
          // ช่องว่างในไฟล์ = คงค่าเดิมไว้ (ไม่ล้างเป็น null)
          return_qty: 'return_qty' in n ? n.return_qty : (prev.return_qty ?? null),
          unit: 'unit' in n ? n.unit : (prev.unit ?? null),
        };
      });
      const { error } = await supabase.from('rg_vendor_notes').insert(payload);
      if (error) continue;
      notesSaved += list.length;
    }
    notesUpdated++;
  }

  res.json({
    updated, skipped, not_mine: notMine, locked,
    plan_pickup_updated: planPickupUpdated, plan_locked: planLocked,
    notes_updated: notesUpdated, notes_saved: notesSaved, bad_rows: badRow,
    bad_dates: badDates, auto_completed: autoClosed,
  });
});

// ---- Vendor: หมวด + เหตุผล ต่อออเดอร์ (ตารางที่ add/remove แถวได้) ----

// ตรวจว่า order เป็นของ vendor คนนี้ (supervisor ผ่านหมด) — คืน order หรือ null
async function ownOrder(req) {
  const order = await loadOrder(req.params.rgNo);
  if (!order) return { err: 404, msg: 'ไม่พบ Order' };
  if (req.user.role === 'vendor' && order.vendor_id !== req.user.id) return { err: 403, msg: 'ไม่ใช่งานของคุณ' };
  return { order };
}

// รับ rows จาก body → คืน { rows } ที่ผ่าน validate หรือ { error }
function cleanNotes(raw) {
  if (!Array.isArray(raw)) return { error: 'รูปแบบข้อมูลไม่ถูกต้อง' };
  const rows = [];
  for (const r of raw) {
    const category = String(r?.category ?? '').trim();
    const reason = String(r?.reason ?? '').trim();
    const qtyRaw = String(r?.return_qty ?? '').trim();
    const unit = String(r?.unit ?? '').trim();
    if (!category && !reason && !qtyRaw && !unit) continue;   // แถวว่าง — ข้าม
    if (!category) return { error: 'กรุณาเลือกหมวดให้ครบทุกแถว' };
    // เหตุผลบังคับเฉพาะหมวด "อื่นๆ" — หมวดอื่นกรอกหรือไม่ก็ได้
    if (category === 'อื่นๆ' && !reason) return { error: 'หมวดอื่นๆ ต้องกรอกเหตุผลให้ครบทุกแถว' };
    // ไม่กรอกจำนวน/หน่วยมา = ถือว่าตรง ไม่ต้องอัปเดต — ไม่ใส่ key ไว้เลย ให้ผู้เรียกเติมค่าเดิม
    const row = { category, reason };
    if (qtyRaw) {
      const n = Number(qtyRaw.replace(/,/g, ''));
      if (!isFinite(n) || n < 0) return { error: 'จำนวนที่รับคืนต้องเป็นตัวเลขไม่ติดลบ' };
      row.return_qty = n;
    }
    if (unit) row.unit = unit;
    rows.push(row);
  }
  return { rows };
}

// GET /api/orders/:rgNo/vendor-notes  (vendor) — รายการหมวด+เหตุผลของออเดอร์
router.get('/:rgNo/vendor-notes', requireRole('vendor'), async (req, res) => {
  const chk = await ownOrder(req);
  if (chk.err) return res.status(chk.err).json({ error: chk.msg });
  const { data, error } = await supabase
    .from('rg_vendor_notes').select('id, category, reason, return_qty, unit')
    .eq('rg_no', req.params.rgNo).order('id', { ascending: true });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

// PUT /api/orders/:rgNo/vendor-notes  (vendor) — แทนที่ทั้งชุด { rows: [{category, reason}] }
router.put('/:rgNo/vendor-notes', requireRole('vendor'), async (req, res) => {
  const chk = await ownOrder(req);
  if (chk.err) return res.status(chk.err).json({ error: chk.msg });
  const { rows, error: ve } = cleanNotes(req.body?.rows);
  if (ve) return res.status(400).json({ error: ve });

  await supabase.from('rg_vendor_notes').delete().eq('rg_no', req.params.rgNo);
  if (rows.length) {
    // หน้าจอนี้เห็นทุกช่องอยู่แล้ว — ลบค่าในช่องแล้วบันทึก = ตั้งใจล้างจริง (เก็บเป็น null)
    const payload = rows.map((r) => ({
      rg_no: req.params.rgNo, created_by: req.user.id,
      category: r.category, reason: r.reason,
      return_qty: r.return_qty ?? null, unit: r.unit ?? null,
    }));
    const { error } = await supabase.from('rg_vendor_notes').insert(payload);
    if (error) return res.status(500).json({ error: error.message });
  }
  res.json({ ok: true, saved: rows.length });
});


// ---- GR: Upload ReportRG ปิดงานตาม "วันที่สร้าง Doc. WH" ----
// POST /api/orders/gr-import  (gr) — multipart: file (ReportRG-*.xlsx)
router.post('/gr-import', requireRole('gr'), upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'ไม่พบไฟล์ (field name ต้องเป็น "file")' });
  let parsed;
  try {
    parsed = parseWorkbook(req.file.buffer);
  } catch (e) {
    return res.status(400).json({ error: 'อ่านไฟล์ Excel ไม่ได้: ' + e.message });
  }
  if (parsed.format !== 'detail' && parsed.format !== 'close') {
    return res.status(400).json({ error: 'ไฟล์นี้ไม่ใช่ ReportRG/ไฟล์ปิดงาน (ต้องมีคอลัมน์ Invoice / Doc. WH หรือ "ว.ด.ปี ที่ Complete")' });
  }

  try {
    // update-only: ทำเฉพาะเลขที่ RG ที่มีอยู่ใน DB แล้ว · RG ใหม่ในไฟล์ → ข้ามทั้งหมด
    const allRg = [...new Set(parsed.items.map((i) => i.rg_no))];
    const existing = new Set();
    for (let i = 0; i < allRg.length; i += 500) {
      const { data: ex } = await supabase.from('rg_headers').select('rg_no').in('rg_no', allRg.slice(i, i + 500));
      for (const e of ex || []) existing.add(e.rg_no);
    }
    const skippedNew = allRg.length - existing.size;

    // เก็บรายการสินค้า (ดี/เสีย) — เฉพาะ RG ที่มีใน DB
    let items = 0;
    const keepRg = allRg.filter((rg) => existing.has(rg));
    if (keepRg.length) {
      const keepItems = mergeItems(parsed.items.filter((it) => existing.has(it.rg_no)));
      await supabase.from('rg_items').delete().in('rg_no', keepRg);
      const { error } = await supabase.from('rg_items').insert(keepItems);
      if (error) throw error;
      items = keepItems.length;
    }

    // รับสินค้าเข้าระบบ / ปิดงาน: RG ที่มี "วันที่สร้าง Doc. WH" = สินค้าเข้าคลังแล้ว
    //   ต้องมีวันที่รับสินค้า + วันกลับคลัง ครบก่อน ถึงจะปิด/รับเข้าระบบได้
    //   ไม่ครบ → คงสถานะเดิม พักไว้ที่ gr_pending_completions แล้ว auto ทีหลัง
    //   ครบแล้ว: มี Remark → gr_received (รอเคลียร์ Remark) · ไม่มี Remark → completed
    let completed = 0, grReceived = 0, already = 0, noDate = 0, pending = 0;
    const withDate = new Set(parsed.completions.map((c) => c.rg_no));
    noDate = [...existing].filter((rg) => !withDate.has(rg)).length;

    // เปิด batch ไว้ก่อน เพื่อเก็บสถานะเดิมของแต่ละใบ (ใช้ย้อนกลับทั้งชุด)
    let batchId = null;
    try {
      const { data: b } = await supabase.from('gr_import_batches')
        .insert({ file_name: req.file.originalname, imported_by: req.user.id })
        .select('id').maybeSingle();
      batchId = b?.id ?? null;
    } catch { /* ยังไม่ได้รัน gr_batch.sql → ทำงานต่อแบบไม่มี batch */ }

    const pendingRows = [];  // วันปิดงานที่ค้างรอวันที่ครบ
    const batchRows = [];    // สถานะเดิมก่อนแก้ (สำหรับย้อนกลับ)
    for (const c of parsed.completions) {
      if (!existing.has(c.rg_no)) continue; // RG ใหม่ → ข้าม
      const { data: cur } = await supabase
        .from('rg_headers')
        .select('status, doc_wh, completed_date, gr_received_date, gr_remark, received_date, returned_date')
        .eq('rg_no', c.rg_no).maybeSingle();
      if (!cur) continue;
      if (cur.status === 'completed') { already++; continue; }

      // วันที่ยังไม่ครบ (ต้องมี received_date, returned_date และ วันที่สร้าง Doc. WH / gr_received_date) → พักไว้ ไม่แตะสถานะ
      const whDate = c.completed_date || cur.gr_received_date;
      if (!cur.received_date || !cur.returned_date || !whDate) {
        pendingRows.push({
          rg_no: c.rg_no, doc_wh: c.doc_wh, completed_date: c.completed_date,
          remark: (c.remark || '').trim() || null,
          imported_by: req.user.id, batch_id: batchId,
        });
        pending++;
        continue;
      }

      batchRows.push({
        batch_id: batchId, rg_no: c.rg_no,
        prev_status: cur.status, prev_doc_wh: cur.doc_wh,
        prev_completed_date: cur.completed_date, prev_gr_received_date: cur.gr_received_date,
        prev_gr_remark: cur.gr_remark,
      });
      const status = await applyCompletion(cur, c, req.user.id);
      if (status === 'completed') completed++;
      else if (status === 'gr_received') grReceived++;
    }

    // เก็บสถานะเดิม + รายการค้าง (best-effort — ยังไม่รัน gr_batch.sql ก็ยังใช้งานได้)
    try {
      if (batchId && batchRows.length) await supabase.from('gr_import_batch_items').insert(batchRows);
      if (pendingRows.length) await supabase.from('gr_pending_completions').upsert(pendingRows, { onConflict: 'rg_no' });
      if (batchId) {
        await supabase.from('gr_import_batches')
          .update({ completed, gr_received: grReceived, pending }).eq('id', batchId);
      }
    } catch { /* ตารางยังไม่มี → ข้าม */ }

    res.json({ items, completed, gr_received: grReceived, already_completed: already, no_doc_date: noDate, pending, batch_id: batchId, skipped_new: skippedNew });

  } catch (e) {
    res.status(500).json({ error: 'บันทึกลงฐานข้อมูลไม่สำเร็จ: ' + e.message });
  }
});

// GET /api/orders/gr-batches  (gr) — ประวัติการ upload ปิดงาน (ล่าสุดก่อน)
router.get('/gr-batches', requireRole('gr'), async (req, res) => {
  const { data, error } = await supabase
    .from('gr_import_batches')
    .select('id, file_name, completed, gr_received, pending, reverted_at, created_at, imported_by')
    .order('id', { ascending: false }).limit(20);
  if (error) return res.status(500).json({ error: 'ยังไม่ได้ติดตั้งตาราง (รัน gr_batch.sql)' });
  res.json(data || []);
});

// POST /api/orders/gr-batches/:id/revert  (gr) — ย้อนกลับการ upload ปิดงานทั้งชุด
//   คืนสถานะ/วันที่ของทุกใบในชุดกลับเป็นค่าก่อน upload + ลบรายการค้างของชุดนั้น
router.post('/gr-batches/:id/revert', requireRole('gr'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'batch ไม่ถูกต้อง' });

  const { data: batch, error: be } = await supabase
    .from('gr_import_batches').select('*').eq('id', id).maybeSingle();
  if (be) return res.status(500).json({ error: 'ยังไม่ได้ติดตั้งตาราง (รัน gr_batch.sql)' });
  if (!batch) return res.status(404).json({ error: 'ไม่พบรายการ upload นี้' });
  if (batch.reverted_at) return res.status(400).json({ error: 'ชุดนี้ย้อนกลับไปแล้ว' });

  const { data: rows } = await supabase
    .from('gr_import_batch_items').select('*').eq('batch_id', id);

  let reverted = 0;
  for (const r of rows || []) {
    const { error } = await supabase.from('rg_headers').update({
      status: r.prev_status,
      doc_wh: r.prev_doc_wh,
      completed_date: r.prev_completed_date,
      gr_received_date: r.prev_gr_received_date,
      gr_remark: r.prev_gr_remark,
      updated_at: now(),
    }).eq('rg_no', r.rg_no);
    if (error) continue;
    reverted++;
    // ลบประวัติที่ batch นี้สร้างไว้ ไม่ให้ KPI/รายงานนับซ้ำ
    await supabase.from('order_tracking').delete()
      .eq('rg_no', r.rg_no).in('status', ['gr_received', 'completed'])
      .gte('created_at', batch.created_at);
    await track(r.rg_no, r.prev_status, req.user.id, { note: `ย้อนกลับ upload #${id}` });
  }

  // รายการที่ค้างรอวันที่ครบจากชุดนี้ — ยกเลิกไปด้วย
  const { data: pend } = await supabase
    .from('gr_pending_completions').select('rg_no').eq('batch_id', id);
  const pendingCleared = (pend || []).length;
  if (pendingCleared) await supabase.from('gr_pending_completions').delete().eq('batch_id', id);

  await supabase.from('gr_import_batches')
    .update({ reverted_at: now(), reverted_by: req.user.id }).eq('id', id);

  res.json({ ok: true, reverted, pending_cleared: pendingCleared });
});

// POST /api/orders/:rgNo/complete  (gr) — ปิดงานรายใบ + แนบเอกสาร (ทางเลือกนอกจากอัปโหลด ReportRG)
router.post('/:rgNo/complete', requireRole('gr'), upload.single('file'), async (req, res) => {
  const order = await loadOrder(req.params.rgNo);
  if (!order) return res.status(404).json({ error: 'ไม่พบ Order' });
  if (order.status === 'completed') return res.status(400).json({ error: 'ออเดอร์นี้ปิดงานไปแล้ว' });

  // ต้องมี วันที่มอบหมาย, วันที่รับสินค้า, วันกลับคลัง ครบทั้ง 3 รายการ
  const missing = [];
  if (!order.assigned_at) missing.push('วันที่มอบหมาย');
  if (!order.received_date) missing.push('วันที่รับสินค้า');
  if (!order.returned_date) missing.push('วันกลับคลัง');
  if (missing.length > 0) {
    return res.status(400).json({
      error: `ไม่สามารถปิดงานได้: ขาดข้อมูล ${missing.join(', ')} (ต้องมีครบทั้ง วันที่มอบหมาย, วันที่รับสินค้า และ วันกลับคลัง)`,
    });
  }

  let url = null;
  if (req.file) {
    const { uploadFile } = await import('../lib/storage.js');
    try {
      url = await uploadFile('complete', req.file.originalname, req.file.buffer, req.file.mimetype);
    } catch (e) {
      return res.status(500).json({ error: 'อัปโหลดไฟล์ไม่สำเร็จ: ' + e.message });
    }
  }

  const today = todayTH();
  const patch = {
    status: 'completed', updated_at: now(),
    gr_received_date: order.gr_received_date || today,
    completed_date: today,
  };
  if (url) patch.completed_file_url = url;
  const { error } = await supabase.from('rg_headers').update(patch).eq('rg_no', req.params.rgNo);
  if (error) return res.status(500).json({ error: error.message });
  if (!order.gr_received_date) {
    await track(req.params.rgNo, 'gr_received', req.user.id, { note: 'ปิดงานจากระบบ' });
  }
  await track(req.params.rgNo, 'completed', req.user.id, { note: url });
  res.json({ ok: true, completed_file_url: url });
});

// POST /api/orders/bulk-complete  (gr) — ปิดงานทีละหลายใบ { rg_nos }
router.post('/bulk-complete', requireRole('gr'), async (req, res) => {
  const { rg_nos } = req.body || {};
  if (!Array.isArray(rg_nos) || !rg_nos.length) return res.status(400).json({ error: 'กรุณาเลือกออเดอร์' });

  const { data: targets, error: se } = await supabase
    .from('rg_headers').select('rg_no, status, assigned_at, received_date, returned_date, gr_received_date').in('rg_no', rg_nos);
  if (se) return res.status(500).json({ error: se.message });
  const list = (targets || []).filter((t) => t.status !== 'completed');
  const already = (targets || []).length - list.length;
  if (!list.length) return res.status(400).json({ error: already ? 'งานที่เลือกปิดแล้วทั้งหมด' : 'ไม่พบออเดอร์ตามที่เลือก' });

  // ต้องมี assigned_at, received_date, returned_date ครบทั้ง 3 รายการ
  const ready = list.filter((t) => t.assigned_at && t.received_date && t.returned_date);
  const skippedMissing = list.length - ready.length;

  if (!ready.length) {
    return res.status(400).json({
      error: `ไม่สามารถปิดงานได้: ทั้ง ${list.length} รายการที่เลือก ยังขาดข้อมูลวันที่ (ต้องมีครบทั้ง วันที่มอบหมาย, วันที่รับสินค้า และ วันกลับคลัง)`,
    });
  }

  const today = todayTH();
  let completed = 0;
  for (const t of ready) {
    const gr_received_date = t.gr_received_date || today;
    const completed_date = today;
    const { error } = await supabase.from('rg_headers')
      .update({ status: 'completed', gr_received_date, completed_date, updated_at: now() })
      .eq('rg_no', t.rg_no).neq('status', 'completed');
    if (!error) {
      completed++;
      if (!t.gr_received_date) {
        await track(t.rg_no, 'gr_received', req.user.id, { note: 'ปิดงานจากระบบ' });
      }
      await track(t.rg_no, 'completed', req.user.id, { note: 'ปิดงาน' });
    }
  }
  res.json({ completed, already_completed: already, skipped_missing_dates: skippedMissing });
});

// PUT /api/orders/:rgNo  (supervisor) — แก้ไขทุก field
router.put('/:rgNo', requireRole('supervisor'), async (req, res) => {
  const allowed = [
    'zone', 'sold_to', 'sold_to_code', 'sold_to_name', 'ship_to_code', 'ship_to_name',
    'qty_boxes', 'qty_pieces', 'reason_note', 'wh_code', 'reason_code', 'reason_text',
    'rg_date', 'sales_org', 'contact_name', 'contact_phone', 'sales_person',
    'province', 'district', 'region', 'area', 'status', 'vendor_id',
    'received_date', 'returned_date', 'completed_date', 'gr_received_date', 'gr_remark',
    'plan_pickup_date', 'plan_return_date',
  ];
  const patch = { updated_at: now() };
  for (const k of allowed) if (k in (req.body || {})) patch[k] = req.body[k];

  if (patch.status === 'completed') {
    const order = await loadOrder(req.params.rgNo);
    if (!order) return res.status(404).json({ error: 'ไม่พบ Order' });
    const asgn = patch.assigned_at ?? order.assigned_at;
    const rec = patch.received_date ?? order.received_date;
    const ret = patch.returned_date ?? order.returned_date;
    if (!asgn || !rec || !ret) {
      return res.status(400).json({
        error: 'ไม่สามารถเปลี่ยนสถานะเป็นปิดงาน (completed) ได้: ต้องมีข้อมูล วันที่มอบหมาย, วันที่รับสินค้า และ วันกลับคลัง ครบทั้ง 3 รายการ',
      });
    }
    const today = todayTH();
    if (!patch.gr_received_date && !order.gr_received_date) patch.gr_received_date = today;
    if (!patch.completed_date && !order.completed_date) patch.completed_date = today;
  }

  let { error } = await supabase.from('rg_headers').update(patch).eq('rg_no', req.params.rgNo);
  if (error && error.code === '42703') {
    delete patch.plan_pickup_date;
    delete patch.plan_return_date;
    ({ error } = await supabase.from('rg_headers').update(patch).eq('rg_no', req.params.rgNo));
  }
  if (error) return res.status(500).json({ error: error.message });
  await track(req.params.rgNo, 'edited', req.user.id);
  res.json({ ok: true });
});

export default router;
