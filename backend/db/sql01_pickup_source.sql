-- CNTMS / เพิ่มคอลัมน์เก็บแหล่งที่มาของแผนนัดเข้ารับ (เช่น จับคู่จาก sql01 ด้วย Ship To หรือ จังหวัด+อำเภอ)
-- รันใน Supabase SQL Editor

alter table rg_headers
  add column if not exists plan_pickup_source text;

-- ค่าที่ใช้:
--   'sql01_ship_to'  = จับคู่อัตโนมัติจาก sql01 ด้วย Ship To (จุดสีเขียว)
--   'sql01_district' = จับคู่อัตโนมัติจาก sql01 ด้วย จังหวัด + อำเภอ (จุดสีส้ม)
--   null             = กำหนดด้วยกติกาเดิม / คีย์มือ

create index if not exists idx_rg_headers_plan_pickup_source
  on rg_headers(plan_pickup_source);

NOTIFY pgrst, 'reload schema';
