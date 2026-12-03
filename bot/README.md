# CNTMS Bot — ซิงก์แผนเข้ารับอัตโนมัติจาก `sql01` (`V_ShipInvoice_Summary`)

ตัวช่วยอัตโนมัติสำหรับรันบนเครื่องคอมพิวเตอร์ภายในบริษัท เพื่อดึงข้อมูลวันส่งสินค้าจาก `V_ShipInvoice_Summary` แล้วส่งเข้าไปเติม **แผนเข้ารับ** ในระบบ CNTMS ทุก 2 ชั่วโมง (**07:00, 09:00, 11:00, 13:00, 15:00, 17:00, 19:00 น.**)

## ขั้นตอนการติดตั้ง (ทำครั้งเดียว)

### 1. เตรียมฝั่งฐานข้อมูลและเซิร์ฟเวอร์ CNTMS
1. รันไฟล์ `backend/db/sql01_pickup_source.sql` ใน **Supabase SQL Editor** เพื่อเพิ่มคอลัมน์เก็บสัญลักษณ์แหล่งที่มา (`plan_pickup_source`)
2. ตั้งค่า Environment Variable ชื่อ **`SQL01_BOT_KEY`** บนเซิร์ฟเวอร์ (เช่น หน้า Render Dashboard หรือ `backend/.env`) เป็นรหัสลับที่ต้องการ

### 2. ตั้งค่าบอทบนเครื่องคอมพิวเตอร์ในบริษัท
1. คัดลอกไฟล์ `config.example.json` เป็น **`config.json`**
2. แก้ไขค่าใน `config.json`:
   - `apiUrl`: URL ของระบบ CNTMS ลงท้ายด้วย `/api/sync/sql01-pickup`
   - `botKey`: รหัสลับที่ตรงกับ `SQL01_BOT_KEY` บนเซิร์ฟเวอร์
   - `sourceType`: เลือกประเภทแหล่งข้อมูล `V_ShipInvoice_Summary`
     - `"access"` — ไฟล์ Microsoft Access (`.accdb` / `.mdb`) ใส่ตำแหน่งไฟล์ใน `accessFilePath`
     - `"odbc"` — เชื่อมผ่าน ODBC DSN ใส่ใน `connectionString` (เช่น `DSN=MyERP;`)
     - `"sqlserver"` — เชื่อม SQL Server โดยตรง ใส่ใน `connectionString`
     - `"csv"` — ทดสอบจากไฟล์ CSV ใส่ตำแหน่งไฟล์ใน `csvFilePath`

### 3. ทดสอบรันก่อนเปิดใช้งานจริง
เปิด PowerShell ในโฟลเดอร์ `bot` แล้วรัน:
```powershell
# ทดสอบแบบ DryRun (ยังไม่บันทึกจริง)
.\sync-sql01-pickup.ps1 -DryRun

# ถ้ายอดจับคู่ถูกต้องแล้ว รันจริง 1 รอบ
.\sync-sql01-pickup.ps1
```
สามารถดูผลการทำงานย้อนหลังได้ที่โฟลเดอร์ `bot/logs/`

### 4. ตั้งเวลารันอัตโนมัติทุก 2 ชั่วโมง (07:00–19:00 น.)
รันคำสั่งนี้ใน PowerShell เพียงครั้งเดียว:
```powershell
.\install-scheduler.ps1
```
ระบบจะสร้างงานชื่อ **`CNTMS_Sync_SQL01_Pickup`** ใน Windows Task Scheduler ให้โดยอัตโนมัติ

## สัญลักษณ์ที่แสดงในหน้าเว็บ (ช่อง "แผนเข้ารับ")
- 🟢 **จุดสีเขียว** = จับคู่อัตโนมัติจาก **`Ship To`**
- 🟠 **จุดสีส้ม** = จับคู่อัตโนมัติจาก **`จังหวัด + อำเภอ`**
- *(ไม่มีจุดสี)* = กำหนดด้วยกติกาเดิมหรือคีย์มือ
