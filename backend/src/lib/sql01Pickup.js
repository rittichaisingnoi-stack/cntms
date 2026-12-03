import { cleanProvince } from './slaRules.js';

export const PICKUP_SOURCE_SHIP_TO = 'sql01_ship_to';
export const PICKUP_SOURCE_DISTRICT = 'sql01_district';

// คืนวันที่ปัจจุบันตามเวลาไทย (UTC+7) รูปแบบ YYYY-MM-DD
export function todayBangkokStr(nowDate = new Date()) {
  const bkk = new Date(nowDate.getTime() + 7 * 60 * 60 * 1000);
  return bkk.toISOString().slice(0, 10);
}

// ทำความสะอาดรหัส Ship To — ตัดช่องว่างและเลข 0 นำหน้า (เช่น "0000127604" -> "127604")
export function normalizeShipTo(val) {
  const s = String(val ?? '').trim();
  if (!s) return '';
  if (/^\d+$/.test(s)) return s.replace(/^0+/, '') || '0';
  return s.toLowerCase();
}

// ทำความสะอาดชื่อจังหวัด (ใช้ตรรกะเดียวกับ slaRules)
export function normalizeProvince(val) {
  return cleanProvince(val).replace(/\s+/g, '');
}

// ทำความสะอาดชื่ออำเภอ/เขต — ตัดคำนำหน้า อ., อำเภอ, เขต, กิ่งอำเภอ และช่องว่าง
export function normalizeDistrict(val) {
  let s = String(val ?? '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^(กิ่งอำเภอ|อำเภอ|อ\.|เขต)\s*/u, '').trim();
  s = s.replace(/\s+/g, '');
  return s;
}

export function makeDistrictKey(province, district) {
  const p = normalizeProvince(province);
  const d = normalizeDistrict(district);
  if (!p || !d) return '';
  return `${p}|${d}`;
}

// ดึงวันที่ส่งสินค้าหลังคำว่า "ส่งสินค้า" จาก REMARK_TP
// รองรับรูปแบบจริง เช่น:
//   "ส่งสินค้า 06.11.2026"
//   "ส่งสินค้า พฤ.12/11/2026"
//   "ส่งสินค้า อ.17.11.2026"
//   "ส่งสินค้า ส. 14/11/2026"
//   "ส่งสินค้าวัน 17.11.2026"
export function parseDeliveryDateFromRemark(remark) {
  const text = String(remark ?? '');
  if (!text) return null;

  const re = /ส่งสินค้า\s*(?:วัน\s*)?(?:(?:จ|อ|พ|พฤ|ศ|ส|อา)\.?\s*)?(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/u;
  const m = text.match(re);
  if (!m) return null;

  const day = Number(m[1]);
  const month = Number(m[2]);
  let year = Number(m[3]);

  if (year < 100) {
    // ปี 2 หลัก: >= 50 ถือเป็น พ.ศ. (เช่น 69 -> 2569 -> 2026), ต่ำกว่าถือเป็น ค.ศ. (เช่น 26 -> 2026)
    year = year >= 50 ? (2500 + year - 543) : (2000 + year);
  } else if (year >= 2400) {
    // ปี พ.ศ. 4 หลัก -> แปลงเป็น ค.ศ.
    year -= 543;
  }

  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) {
    return null;
  }

  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }

  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// สร้างดัชนีค้นหาวันส่งสินค้ารอบถัดไปที่ใกล้ที่สุด (นับจาก today) แยกตาม Ship To และ จังหวัด+อำเภอ
export function buildSql01Index(rows = [], today = todayBangkokStr()) {
  const byShipTo = new Map();
  const byDistrict = new Map();
  let parsedUpcomingCount = 0;

  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const remark = r.REMARK_TP ?? r.remark_tp ?? r.Remark_TP ?? '';
    const deliveryDate = parseDeliveryDateFromRemark(remark);
    if (!deliveryDate || deliveryDate < today) continue;

    parsedUpcomingCount += 1;

    const shipTo = normalizeShipTo(r.SHIP_TO ?? r.ship_to ?? r.Ship_To ?? '');
    if (shipTo) {
      const prev = byShipTo.get(shipTo);
      if (!prev || deliveryDate < prev) byShipTo.set(shipTo, deliveryDate);
    }

    const dKey = makeDistrictKey(
      r.PROVINCE ?? r.province ?? r.Province ?? '',
      r.DISTRICT ?? r.district ?? r.District ?? '',
    );
    if (dKey) {
      const prev = byDistrict.get(dKey);
      if (!prev || deliveryDate < prev) byDistrict.set(dKey, deliveryDate);
    }
  }

  return { byShipTo, byDistrict, parsedUpcomingCount };
}

// จับคู่ใบงาน RG 1 ใบกับดัชนี sql01:
//   1) ถ้ามีแผนเข้ารับอยู่แล้ว -> คืน null (ห้ามอัปเดตทับ)
//   2) จับคู่ด้วย Ship To (rg_headers.sold_to) ก่อน
//   3) ถ้าไม่เจอ -> จับคู่ด้วย จังหวัด + อำเภอ (rg_headers.province + rg_headers.district)
//   4) ถ้ายังไม่เจอ -> คืน null (ปล่อยว่างไว้เหมือนเดิม)
export function matchOrderPickup(order, index) {
  if (!order || order.plan_pickup_date) return null;

  const shipTo = normalizeShipTo(order.sold_to);
  if (shipTo && index.byShipTo.has(shipTo)) {
    return {
      plan_pickup_date: index.byShipTo.get(shipTo),
      plan_pickup_source: PICKUP_SOURCE_SHIP_TO,
    };
  }

  const dKey = makeDistrictKey(order.province, order.district);
  if (dKey && index.byDistrict.has(dKey)) {
    return {
      plan_pickup_date: index.byDistrict.get(dKey),
      plan_pickup_source: PICKUP_SOURCE_DISTRICT,
    };
  }

  return null;
}
