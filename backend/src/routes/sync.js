import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../lib/supabase.js';
import { requireAuth } from '../lib/auth.js';
import {
  buildSql01Index,
  matchOrderPickup,
  todayBangkokStr,
  PICKUP_SOURCE_SHIP_TO,
  PICKUP_SOURCE_DISTRICT,
} from '../lib/sql01Pickup.js';

const router = Router();

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// อนุญาตทั้งบอทที่ส่ง X-Bot-Key ตรงกับ SQL01_BOT_KEY หรือ Supervisor ที่ล็อกอินอยู่
async function requireBotOrSupervisor(req, res, next) {
  const expectedKey = process.env.SQL01_BOT_KEY || '';
  const headerKey = req.headers['x-bot-key']
    || (String(req.headers.authorization || '').startsWith('Bot ')
      ? String(req.headers.authorization).slice(4)
      : '');

  if (expectedKey && headerKey && safeEqual(headerKey, expectedKey)) {
    req.syncActor = 'bot:sql01';
    return next();
  }

  return requireAuth(req, res, () => {
    if (req.user?.role === 'supervisor') {
      req.syncActor = `user:${req.user.username}`;
      return next();
    }
    return res.status(403).json({ error: 'ไม่มีสิทธิ์ใช้งานส่วนนี้' });
  });
}

const SYNCABLE_STATUSES = ['pending', 'assigned_vendor'];

// POST /api/sync/sql01-pickup
// Body: { rows: [{ SHIP_TO, PROVINCE, DISTRICT, REMARK_TP }, ...], dryRun?: boolean }
router.post('/sql01-pickup', requireBotOrSupervisor, async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : null;
    if (!rows) {
      return res.status(400).json({ error: 'กรุณาส่งข้อมูลรูปแบบ { rows: [...] }' });
    }
    const dryRun = Boolean(req.body?.dryRun);
    const today = todayBangkokStr();
    const index = buildSql01Index(rows, today);

    // ดึงเฉพาะใบงาน RG ที่ยังไม่มีแผนเข้ารับ และอยู่ในสถานะ รอจัดพื้นที่ (pending) หรือ มอบหมายแล้ว (assigned_vendor) เท่านั้น
    const { data: pendingOrders, error: loadErr } = await supabase
      .from('rg_headers')
      .select('rg_no, sold_to, province, district, plan_pickup_date, status')
      .is('plan_pickup_date', null)
      .in('status', SYNCABLE_STATUSES);

    if (loadErr) throw loadErr;

    const updates = [];
    let matchedByShipTo = 0;
    let matchedByDistrict = 0;

    for (const order of pendingOrders || []) {
      const match = matchOrderPickup(order, index);
      if (!match) continue;
      if (match.plan_pickup_source === PICKUP_SOURCE_SHIP_TO) matchedByShipTo += 1;
      else if (match.plan_pickup_source === PICKUP_SOURCE_DISTRICT) matchedByDistrict += 1;
      updates.push({
        rg_no: order.rg_no,
        sold_to: order.sold_to || null,
        province: order.province || null,
        district: order.district || null,
        ...match,
      });
    }

    let updated = 0;
    let sourceColumnMissing = false;
    const nowIso = new Date().toISOString();

    if (!dryRun && updates.length > 0) {
      for (const u of updates) {
        const payload = sourceColumnMissing
          ? { plan_pickup_date: u.plan_pickup_date, updated_at: nowIso }
          : {
              plan_pickup_date: u.plan_pickup_date,
              plan_pickup_source: u.plan_pickup_source,
              updated_at: nowIso,
            };

        let { error: upErr } = await supabase
          .from('rg_headers')
          .update(payload)
          .eq('rg_no', u.rg_no)
          .is('plan_pickup_date', null)
          .in('status', SYNCABLE_STATUSES);

        // กันกรณีฐานข้อมูลยังไม่ได้รัน migration เพิ่มคอลัมน์ plan_pickup_source
        if (upErr && !sourceColumnMissing && /plan_pickup_source/i.test(upErr.message || '')) {
          sourceColumnMissing = true;
          const retry = await supabase
            .from('rg_headers')
            .update({ plan_pickup_date: u.plan_pickup_date, updated_at: nowIso })
            .eq('rg_no', u.rg_no)
            .is('plan_pickup_date', null)
            .in('status', SYNCABLE_STATUSES);
          upErr = retry.error;
        }

        if (upErr) throw upErr;
        updated += 1;
      }
    }

    res.json({
      ok: true,
      dryRun,
      today,
      receivedRows: rows.length,
      parsedUpcomingDates: index.parsedUpcomingCount,
      indexedShipTo: index.byShipTo.size,
      indexedDistricts: index.byDistrict.size,
      pendingOrders: (pendingOrders || []).length,
      matchedTotal: updates.length,
      matchedByShipTo,
      matchedByDistrict,
      unmatched: (pendingOrders || []).length - updates.length,
      updated: dryRun ? 0 : updated,
      matchedItems: updates,
      ...(sourceColumnMissing
        ? { warning: 'ยังไม่ได้รัน backend/db/sql01_pickup_source.sql ในฐานข้อมูล จึงยังไม่สามารถบันทึกสัญลักษณ์แหล่งที่มาได้' }
        : {}),
    });
  } catch (err) {
    console.error('[sync/sql01-pickup]', err);
    res.status(500).json({ error: err.message || 'ซิงก์แผนเข้ารับไม่สำเร็จ' });
  }
});

export default router;
