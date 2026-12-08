# Solar Ops — Solar Meter Dashboard

ระบบติดตามการผลิตไฟฟ้าจากอินเวอร์เตอร์โซลาร์ขนาดเล็ก: นำเข้าข้อมูลมิเตอร์จาก CSV เข้า MySQL, ให้บริการ REST API และแสดงผลแดชบอร์ดหน้าเดียวพร้อมกราฟกำลังไฟ ตารางพลังงานรายวัน และการแจ้งเตือนสถานะผิดปกติ

![Dashboard](docs/dashboard.png)

---

## 1. สิ่งที่ทำ

| ส่วน | รายละเอียด |
|---|---|
| **Ingest** | นำเข้า `sample_meter_data.csv` (1,723 แถว, ทุก 5 นาที, 2 อุปกรณ์, 3 วัน) เข้า MySQL แบบ idempotent พร้อมตรวจและทำความสะอาดข้อมูล |
| **Backend** | Node.js 22 + Express 4 — `GET /readings`, `GET /devices/:id/daily-energy`, `GET /devices`, `GET /alerts`, `GET /meta`, `GET /health` |
| **Frontend** | หน้าเดียว (vanilla JS + Chart.js) เลือกอุปกรณ์ได้ กราฟเส้นกำลังไฟตามเวลา ตารางสรุป kWh รายวัน และแผงเหตุการณ์ผิดปกติ |
| **Infra** | Docker Compose 2 services: `app` (Express + static UI) และ `db` (MySQL 8.4) |
| **ส่วนเสริม** | ตรวจจับและแจ้งเตือนเหตุการณ์ผิดปกติ (device status / data gap) + webhook แบบไม่บังคับ |

---

## 2. เริ่มใช้งาน

### ต้องมี

- Docker Desktop (หรือ Docker Engine + Compose v2)

### รัน

```bash
docker compose up --build -d
```

เปิดเบราว์เซอร์ที่ **http://localhost:8080**

ครั้งแรกจะใช้เวลาสักครู่เพื่อ pull image MySQL, build app และรอ MySQL พร้อม จากนั้น app จะสร้าง schema และ import `sample_meter_data.csv` ให้อัตโนมัติเมื่อฐานข้อมูลยังว่าง

```bash
docker compose ps           # ดูสถานะ (ควรเห็นแค่ app + db)
docker compose logs -f app  # ดู log ของ API/import
```

### พอร์ต

| Service | URL / พอร์ต |
|---|---|
| Web UI + API | http://localhost:8080 (เช่น `/devices`, `/api/devices`) |
| MySQL (host) | `localhost:3307` (user `solar` / pass `solarpass`) |

ถ้าพอร์ตชนกับของเดิม ให้คัดลอก `.env.example` เป็น `.env` แล้วแก้ `APP_PORT`, `DB_PORT`

### คำสั่งที่มีประโยชน์

```bash
# import CSV ซ้ำ (ปลอดภัย: ข้อมูลเดิมจะไม่ถูกนับซ้ำ)
docker compose exec app node src/import.js

# reset ฐานข้อมูลทั้งหมดแล้ว seed ใหม่
docker compose down -v && docker compose up --build -d

# ตรวจ API
curl http://localhost:8080/health
```

> หมายเหตุ: app จะ seed CSV เฉพาะตอนที่ตาราง `readings` ว่าง และตั้ง `SEED_ON_START=false` เพื่อปิดได้ — การ import ซ้ำเป็น idempotent (รายงาน `inserted 0`)

### Deploy บน Railway (1 app service + MySQL)

`railway.json` ตั้งค่า build จาก `backend/Dockerfile` และ healthcheck `/health` ไว้แล้ว — Railway จะ inject `PORT` ให้ app ฟังอัตโนมัติ (ไม่ต้องมี nginx)

1. Push repository ขึ้น GitHub
2. Railway → **New Project** → **Deploy from GitHub repo** → เลือก repo
3. **Add → Database → MySQL**
4. ที่ service `app` → **Variables** ใส่:

```text
DB_HOST=${{MySQL.MYSQLHOST}}
DB_PORT=${{MySQL.MYSQLPORT}}
DB_USER=${{MySQL.MYSQLUSER}}
DB_PASSWORD=${{MySQL.MYSQLPASSWORD}}
DB_NAME=${{MySQL.MYSQLDATABASE}}
APP_TZ_OFFSET=+07:00
APP_TZ_LABEL=Asia/Bangkok
SEED_ON_START=true
```

> `MySQL` ใน `${{...}}` คือชื่อ service ฐานข้อมูล — ถ้าตั้งชื่ออื่นให้แก้ namespace ให้ตรงกัน (หรือใช้ `MYSQL_URL=${{MySQL.MYSQL_URL}}` ตัวเดียวก็ได้ เพราะ config รองรับทั้ง `MYSQL_URL` และ `MYSQLHOST/MYSQLPORT/...`)

5. **Settings → Networking → Generate Domain**
6. เปิด domain — ครั้งแรก app จะสร้าง schema และ seed CSV ให้เอง (log จะขึ้น `empty database — seeding from ...`)

เมื่อมีข้อมูลจริงจาก pipeline อื่นแล้ว ตั้ง `SEED_ON_START=false` เพื่อไม่ให้ seed ซ้ำ

---

## 3. สถาปัตยกรรม

```mermaid
flowchart LR
    csv["sample_meter_data.csv<br/>(baked into image)"] -->|seed on first boot| app
    browser["เบราว์เซอร์"] -->|"UI + /api (same origin)"| app["app service (Express)<br/>static files + REST API"]
    app <--> db[("MySQL 8.4<br/>readings · devices · alerts · import_runs")]
```

- **Service เดียวเสิร์ฟทั้ง UI และ API**: frontend เรียก `/api/...` แบบ same-origin ไม่ต้องมี nginx หรือจัดการ CORS และบน Railway มี public domain เดียว
- **Schema + seed อัตโนมัติ**: ตอน boot app จะ `ensureSchema()` และ import CSV เมื่อตาราง `readings` ว่าง (ปิดได้ด้วย `SEED_ON_START=false`) ทำให้ deploy ครั้งแรกใช้งานได้ทันที
- **Chart.js เสิร์ฟจาก `node_modules`**: ไม่พึ่ง CDN และไม่ต้อง vendor ไฟล์ซ้ำใน repo
- **ข้อแลกเปลี่ยน**: frontend กับ API ผูกกันใน service เดียว — ถ้าโตขึ้นสามารถแยก static ไป CDN/nginx ได้โดยไม่ต้องแก้ API

---

## 4. โครงสร้างโปรเจกต์

```text
.
├── docker-compose.yml
├── railway.json               # Railway build/deploy config
├── .dockerignore
├── .env.example
├── sample_meter_data.csv
├── docs/dashboard.png
├── backend/
│   ├── Dockerfile             # build context = repo root
│   ├── package.json
│   ├── db/schema.sql          # DDL + comments
│   └── src/
│       ├── server.js          # express app + static UI + bootstrap/listen
│       ├── routes/            # thin routers — one file per API endpoint
│       │   ├── index.js
│       │   ├── health.routes.js
│       │   ├── devices.routes.js
│       │   ├── readings.routes.js
│       │   ├── daily-energy.routes.js
│       │   ├── alerts.routes.js
│       │   └── meta.routes.js
│       ├── controllers/       # request handlers (SQL + response shaping)
│       │   ├── health.controller.js
│       │   ├── devices.controller.js
│       │   ├── readings.controller.js
│       │   ├── daily-energy.controller.js
│       │   ├── alerts.controller.js
│       │   ├── meta.controller.js
│       │   └── shared.js      # shared device/range/round helpers
│       ├── import.js          # CSV -> MySQL (idempotent, used by seed)
│       ├── alerts.js          # derive alert episodes
│       ├── migrate.js         # ensure schema
│       ├── db.js              # mysql2 pool
│       ├── http.js            # HttpError + asyncHandler
│       └── time.js            # UTC <-> +07:00 helpers
└── frontend/
    └── public/
        ├── index.html
        ├── styles.css
        └── app.js             # fetch + Chart.js + rendering
```

**หลักการแบ่งชั้น:** `routes/*.routes.js` ทำหน้าที่แค่ประกาศ path และผูกกับ handler (ไม่รู้จัก SQL) ส่วน `controllers/*.controller.js` ถือ logic ของแต่ละ endpoint และ `controllers/shared.js` เก็บ helper ที่ใช้ร่วมกัน (ตรวจอุปกรณ์, resolve ช่วงเวลา, ปัดเศษ) — เพิ่ม endpoint ใหม่ได้ด้วยการเพิ่ม route 1 ไฟล์ + controller 1 ไฟล์

---

## 5. การออกแบบฐานข้อมูล

Schema เต็มอยู่ที่ [`backend/db/schema.sql`](backend/db/schema.sql)

| ตาราง | หน้าที่ | จุดสำคัญ |
|---|---|---|
| `devices` | ทะเบียนอุปกรณ์ | `device_id` เป็น natural key |
| `readings` | ข้อมูลมิเตอร์ทุก 5 นาที | `UNIQUE (device_id, recorded_at)` กันข้อมูลซ้ำที่ระดับฐานข้อมูล |
| `alerts` | episode ของเหตุการณ์ผิดปกติ | `UNIQUE (device_id, kind, started_at)` ทำให้ rebuild แบบ idempotent |
| `import_runs` | ประวัติการนำเข้า | เก็บจำนวนแถว/แถวซ้ำ/แถวเสีย เพื่อตรวจย้อนหลัง |

### เหตุผลของการออกแบบ

1. **เก็บ `energy_total_kwh` เป็น DECIMAL(12,3)** ตามค่ามิเตอร์ดิบ ไม่ปัดเพิ่ม — ใช้คำนวณพลังงานรายวันแบบแม่นยำ
2. **เก็บทั้ง `power_w` (cleaned) และ `power_raw_w` (ค่าดิบ)** — กราฟใช้ค่าที่ทำความสะอาดแล้ว แต่ยังตรวจสอบค่าดิบได้ว่าเกิดอะไรขึ้น
3. **`quality_flags`** เก็บ warning ระดับแถว เช่น `negative_power` โดยไม่ทำให้ข้อมูลทั้งแถวหาย
4. **เก็บเวลาเป็น UTC (`DATETIME(3)`)** แล้วแปลงเป็นเวลาไทย (`+07:00`) ตอน aggregate รายวันด้วย `CONVERT_TZ(recorded_at, '+00:00', '+07:00')` — ไม่พึ่ง timezone tables และรองรับ DST ของโซนอื่นในอนาคต
5. **Unique key เป็น natural key** ทำให้ import ซ้ำไม่เกิดข้อมูลซ้ำ และใช้เป็น index สำหรับ query ตามช่วงเวลาได้ทันที
6. **Alerts เป็นตารางที่ derive จาก readings** ไม่ใช่ข้อมูลที่รับเข้ามา — เมื่อข้อมูลเปลี่ยน (เช่น gap ถูกเติมภายหลัง) episode ที่ไม่จริงจะถูกลบออก

---

## 6. API

Base URL: `http://localhost:8080` — ใช้ได้ทั้ง `/devices` และ `/api/devices` (frontend เรียกผ่าน `/api`), พร้อม UI ที่ `/`

| Method | Path | คำอธิบาย |
|---|---|---|
| GET | `/health` | ตรวจการเชื่อมต่อ DB |
| GET | `/devices` | รายการอุปกรณ์ + สถานะ/ข้อมูลล่าสุด |
| GET | `/readings?device_id=&from=&to=&bucket=` | time series กำลังไฟ |
| GET | `/devices/:id/daily-energy?from=&to=` | พลังงานรายวัน (kWh) |
| GET | `/alerts?device_id=&from=&to=&limit=` | เหตุการณ์ผิดปกติ |
| GET | `/meta` | ช่วงข้อมูล, สถิติคุณภาพข้อมูล, import ล่าสุด |

### เวลาและช่วงข้อมูล

- `from` / `to` รับ ISO 8601 และ **เป็นแบบ inclusive**
- ถ้าไม่ระบุ offset จะตีความเป็นเวลาของแอป (`APP_TZ_OFFSET`, ค่าเริ่มต้น `+07:00`)
- ถ้าไม่ส่ง `from`/`to` ของ `/readings` จะใช้ **24 ชั่วโมงล่าสุดของข้อมูลอุปกรณ์นั้น** (ไม่ใช่เวลาปัจจุบัน) เพื่อให้ dataset ตัวอย่างที่หยุดอยู่ยังใช้งานได้
- ค่า `t` ที่ตอบกลับเป็น ISO พร้อม offset เช่น `2026-12-01T06:05:00+07:00` เสมอ

### ตัวอย่าง

```bash
curl "http://localhost:8080/devices/INV-01/daily-energy"
```

ตัวอย่างย่อ (บางฟิลด์ถูกตัดออกเพื่อความกระชับ):

```json
{
  "device_id": "INV-01",
  "timezone": { "offset": "+07:00", "label": "Asia/Bangkok" },
  "interval_minutes": 5,
  "days": [
    {
      "date": "2026-12-01",
      "energy_kwh": 31.484,
      "peak_power_w": 4349,
      "avg_power_w": 1311.8,
      "sample_count": 288,
      "expected_samples": 288,
      "coverage_pct": 100,
      "abnormal_samples": 0,
      "counter_resets": 0
    },
    {
      "date": "2026-12-02",
      "energy_kwh": 26.116,
      "peak_power_w": 4058,
      "sample_count": 282,
      "expected_samples": 288,
      "coverage_pct": 97.9,
      "abnormal_samples": 0
    }
  ],
  "totals": { "energy_kwh": 89.144, "peak_power_w": 4349, "days": 3, "samples": 858 }
}
```

```bash
# กำลังไฟช่วง 3 ชั่วโมง (ส่ง offset ต้อง encode + เป็น %2B)
curl "http://localhost:8080/readings?device_id=INV-02&from=2026-12-03T09:00:00%2B07:00&to=2026-12-03T12:00:00%2B07:00"
```

```json
{
  "device_id": "INV-02",
  "from": "2026-12-03T09:00:00+07:00",
  "to": "2026-12-03T12:00:00+07:00",
  "bucket_seconds": null,
  "count": 37,
  "gaps": [],
  "summary": {
    "samples": 37,
    "energy_kwh": 6.892,
    "energy_source": "meter_delta",
    "baseline_at": "2026-12-03T08:55:00+07:00",
    "peak_power_w": 2620,
    "avg_voltage_v": 232.1,
    "abnormal_samples": 8
  },
  "readings": [
    { "t": "2026-12-03T09:00:00+07:00", "power_w": 1699, "energy_kwh": 907.551, "voltage_v": 231.4, "status": "OK" }
  ]
}
```

### Downsampling

- `bucket` รับค่า `auto` (ค่าเริ่มต้น), วินาที (`300`), หรือ `5m` / `1h`
- ถ้าจำนวนจุดดิบมากกว่า 2,000 จุด ระบบจะเลือก bucket ให้อัตโนมัติเพื่อให้กราฟไม่หนักเกินไป
- ในโหมด bucket ค่าที่ได้คือ `AVG(power_w)`, `MAX(power_w)` และจำนวน `samples` ของ bucket นั้น

### Error responses

```json
{ "error": { "code": "DEVICE_NOT_FOUND", "message": "Unknown device \"NOPE\"" } }
```

---

## 7. การคำนวณพลังงานรายวัน

### สูตรที่ใช้

```text
delta(t)   = max(energy_total_kwh(t) − energy_total_kwh(t−1), 0)
day(t)     = วันที่ตามเวลาไทยของ t
energy(day) = Σ delta(t) ของ t ในวันนั้น
```

- ใช้ **ผลต่างของมิเตอร์สะสม** ไม่ใช่การอินทิเกรตกำลังไฟ
- `max(..., 0)` กันกรณีมิเตอร์รีเซ็ต และนับจำนวน `counter_resets` แยกต่างหาก
- ค่าแรกของชุดข้อมูลไม่มี delta (เป็น baseline) เพราะค่ามิเตอร์เริ่มต้นไม่ใช่พลังงานที่ผลิตในช่วงนั้น
- วันแรก/วันสุดท้ายของ dataset คำนวณ coverage จากช่วงข้อมูลจริง ไม่ใช่ 288 คงที่

### ทำไมไม่ใช้ `Σ power × Δt`

เพราะข้อมูลจริงมีสองปัญหาที่ทำให้ผลรวมจากกำลังไฟต่ำกว่าความจริง:

| อุปกรณ์ | `Σ P × 5 นาที` | ผลต่างมิเตอร์ | ผลต่าง |
|---|---:|---:|---:|
| INV-01 | 88.083 kWh | **89.144 kWh** | 1.061 kWh |
| INV-02 | 52.230 kWh | **53.731 kWh** | 1.501 kWh |
| รวม | 140.313 kWh | **142.875 kWh** | 2.562 kWh |

- INV-01: ช่วงข้อมูลขาด 35 นาที (12:55–13:30) มีพลังงานจริง 1.233 kWh ที่ไม่มีค่า power ให้อินทิเกรต
- INV-02: ระหว่าง ERROR/FAULT (10:00–10:35) มิเตอร์ยังเดินต่อ 1.501 kWh แต่ `power_w` ถูกรายงานเป็น 0 จึงทำให้ดูเหมือนไม่มีไฟผลิต

### ตารางผลลัพธ์ที่ตรวจสอบแล้ว

| วันที่ | INV-01 (kWh) | INV-02 (kWh) |
|---|---:|---:|
| 1 ธ.ค. 2026 | 31.484 | 19.025 |
| 2 ธ.ค. 2026 | 26.116 | 15.674 |
| 3 ธ.ค. 2026 | 31.544 | 19.032 |
| **รวม** | **89.144** | **53.731** |

ตัวเลขชุดนี้ตรงกับผลคำนวณอิสระจาก CSV ด้วย Python (ผลต่างมิเตอร์รายวัน) และตรงกับ totals ใน API

---

## 8. ปัญหาที่พบในข้อมูล และวิธีจัดการ

ข้อมูลมี 1,723 แถว (1,722 แถวไม่ซ้ำ) พบปัญหาดังนี้:

| # | ปัญหา | หลักฐานในข้อมูล | ผลกระทบถ้าไม่จัดการ | วิธีจัดการ |
|---|---|---|---|---|
| 1 | **แถวซ้ำ** | INV-01 `2026-12-02 00:55` ซ้ำกัน 2 แถว (บรรทัด 301–302 ของไฟล์) | นับพลังงานซ้ำ | `UNIQUE (device_id, recorded_at)` + upsert; รายงานจำนวนที่ตัดออก (1) |
| 2 | **ข้อมูลขาดหาย** | INV-01 ไม่มีข้อมูล 12:55 → 13:30 (35 นาที, ขาด 6 ตัวอย่าง) | กราฟลากเส้นตรงข้ามช่วงที่ไม่มีข้อมูล ทำให้เข้าใจผิด | แสดงช่องว่างจริงบนกราฟ (`null` break), coverage 282/288 (97.9%), สร้าง alert `data_gap`; พลังงานยังถูกต้องเพราะใช้ผลต่างมิเตอร์ |
| 3 | **กำลังไฟติดลบ** | INV-02 `2026-12-03 10:00` = `-1 W` สถานะ ERROR | กราฟมีจุดติดลบ/ค่าเฉลี่ยเพี้ยน | เก็บค่าดิบใน `power_raw_w`, ตั้ง `power_w = NULL` + flag `negative_power`, ไม่นำไป Plot/เฉลี่ย |
| 4 | **สถานะผิดปกติแต่ยังผลิตไฟ** | INV-02 ERROR 1 ตัวอย่าง + FAULT 7 ตัวอย่าง (10:00–10:35) แต่ `energy_total` เพิ่ม 1.501 kWh | ถ้าใช้กำลังไฟจะเห็นเป็น 0 และรายงานพลังงานขาด | ไม่ zero พลังงานจากสถานะ; คำนวณจากมิเตอร์ + แสดงแถบสีแดงและ alert ระดับ critical |
| 5 | **power กับ energy ไม่สอดคล้องกันแบบตรง ๆ** | `e(t) − e(t−1) ≈ P(t) × 5 นาที` (ตรง 856/857 คู่ของ INV-01 และ 855/863 ของ INV-02 ภายใน 0.003 kWh) | ถ้าเหมาว่าเป็น left-labeled หรืออินทิเกรต P จะคลาดเคลื่อน | ใช้มิเตอร์เป็น source of truth; ใช้ power เฉพาะกราฟ; เอกสารระบุว่าเป็นการอ่านแบบ right-labeled |
| 6 | **ความละเอียดมิเตอร์ 0.001 kWh** | ค่า energy ถูกปัดทศนิยม 3 ตำแหน่ง | ผลต่างรายช่วงมีความคลาดเคลื่อนประมาณ ±12 W | หลีกเลี่ยงการอินทิเกรต P; ใช้ผลต่างสะสมซึ่งคลาดเคลื่อนน้อยกว่าและไม่สะสม |
| 7 | **เวลาเป็น +07:00 ทั้งไฟล์** | ทุกแถวลงท้าย `+07:00` | ถ้า group ตาม UTC วันจะเพี้ยน 7 ชั่วโมง | เก็บ UTC, group ด้วย `CONVERT_TZ` เป็นเวลาไทย; ตรวจแล้วได้วันละ 288 ตัวอย่าง (00:00–23:55) |
| 8 | **มิเตอร์อาจรีเซ็ต (ยังไม่เกิดในข้อมูลนี้)** | − | พลังงานรายวันติดลบ/กระโดด | `GREATEST(..., 0)` + นับ `counter_resets` รายวัน; ข้อมูลยังคงถูกเก็บ |

> หมายเหตุ: ไม่มีการ interpolate ค่าที่ขาด เพราะจะสร้างข้อมูลที่ไม่มีอยู่จริงขึ้นมา — ตัวเลขพลังงานยังครบถ้วนจากมิเตอร์ และ UI แสดงช่องว่างอย่างชัดเจน

---

## 9. การแจ้งเตือน (ส่วนเสริม)

- **Device status episode**: ตัวอย่างสถานะไม่ใช่ `OK` ที่ต่อเนื่องกัน (ช่วงห่าง ≤ 7.5 นาที) ถูกรวมเป็น episode เดียว และเก็บสถานะที่รุนแรงที่สุด (`ERROR` > `FAULT` > `OFFLINE` > `UNKNOWN`)
- **Data gap episode**: ช่วงที่ไม่มีข้อมูลนานกว่า 3 ช่วงการบันทึก (15 นาที)
- API: `GET /alerts` และ UI แสดงเป็นแผงด้านขวา คลิกเพื่อซูมไปยังช่วงเหตุการณ์
- **Webhook (ไม่บังคับ)**: ตั้ง `ALERT_WEBHOOK_URL` แล้วระบบจะ POST JSON เมื่อพบ episode ใหม่เท่านั้น (ไม่ส่งซ้ำเมื่อ import ซ้ำ) — ใช้ต่อกับ Slack/Discord/LINE Messaging API proxy ได้

ตัวอย่าง payload:

```json
{
  "event": "new_alerts",
  "alerts": [
    {
      "device_id": "INV-02",
      "kind": "device_status",
      "severity": "critical",
      "status": "ERROR",
      "started_at": "2026-12-03T10:00:00+07:00",
      "ended_at": "2026-12-03T10:35:00+07:00",
      "duration_minutes": 35,
      "message": "ERROR reported for 35 min (8 samples)"
    }
  ]
}
```

---

## 10. สิ่งที่ตรวจสอบแล้ว

1. **Import**: `1,723` แถว → `1,722` ตัวอย่างไม่ซ้ำ, ตัดแถวซ้ำ `1`, แก้ `negative_power` `1`, สร้าง alert 2 episodes (device_status 1 + data_gap 1), ใช้เวลา ~0.2 วินาที
2. **Idempotency**: `docker compose exec app node src/import.js` ซ้ำ → `inserted 0`, `already in database 1,722`, `new alert episodes 0`
3. **ความถูกต้องของพลังงานรายวัน**: เทียบกับสคริปต์ Python ที่อ่าน CSV โดยตรง — ตรงกันทุกวัน (31.484 / 26.116 / 31.544 และ 19.025 / 15.674 / 19.032)
4. **API**: ตรวจ `/readings` ทั้งแบบ raw และ bucket, `/daily-energy`, `/alerts`, `/meta`, `/health`, กรณี device ไม่มีจริง (404), ช่วงเวลาไม่ถูกต้อง (400)
5. **UI**: ตรวจการสลับอุปกรณ์, preset ช่วงเวลา, การซูมจาก alert, ช่วงที่ไม่มีข้อมูล (empty state), และ responsive ที่ความกว้างมือถือ
6. **Single service**: `/`, `/styles.css`, `/app.js`, `/vendor/chart.umd.js` และ API ทั้งหมดทำงานบนพอร์ตเดียว (8080) โดยไม่มี nginx
7. **First boot / restart**: ลบ volume แล้วรันใหม่ → สร้าง schema + seed อัตโนมัติ; restart ซ้ำ → ขึ้น `database already has 1722 readings — skipping seed import`

---

## 11. ข้อจำกัดและสิ่งที่ควรทำต่อ (ถ้ามีเวลามากขึ้น)

1. **Ingest แบบ real-time** — รับข้อมูลผ่าน MQTT/HTTP พร้อม idempotency key, queue และ retry แทนการ import CSV แบบ one-shot
2. **Daily rollup table** — pre-aggregate พลังงานรายวัน/รายชั่วโมงด้วย scheduled job หรือ materialized view เพื่อให้ query เร็วเมื่อข้อมูลโตถึงหลักล้านแถว (ปัจจุบัน window function อ่านประวัติทั้งอุปกรณ์ต่อครั้ง ซึ่งเพียงพอสำหรับ dataset นี้)
3. **Testing & CI** — เพิ่ม integration test (Testcontainers + supertest) และ GitHub Actions; ตอนนี้ตรวจด้วย API + สคริปต์ cross-check
4. **Migrations tool** — ใช้ Knex/Prisma migrate แทน `CREATE TABLE IF NOT EXISTS` เมื่อ schema เริ่มมีเวอร์ชัน
5. **Auth / multi-tenant** — API ตอนนี้เปิดสาธารณะและ CORS `*` เหมาะกับเดโมเท่านั้น ควรมี API key/JWT และจำกัดสิทธิ์รายอุปกรณ์
6. **Alert ที่ฉลาดขึ้น** — แจ้งเตือนเมื่อ production ต่ำกว่าที่คาดจาก irradiance/capacity, ack/silence, และส่ง LINE/Slack จริง
7. **Production hardening** — Railway พร้อม deploy แล้ว (ดูหัวข้อ 2); ก่อนใช้จริงควรตั้ง backup/retention ของ MySQL, จำกัด CORS, เพิ่ม rate limit และตรวจสอบว่า `SEED_ON_START` ตรงกับ pipeline ข้อมูลจริง
8. **Observability** — structured logs, metrics (import duration, API p95), health/readiness แยกจากกัน

---

## 12. แนวทางเดโม (ประมาณ 5–10 นาที)

1. เปิด `http://localhost:8080` — ชี้ให้เห็น KPI รวม, กราฟ 3 วัน และ coverage 99.3%
2. สลับไป **INV-02** — เห็นแถบสีแดงช่วง 3 ธ.ค. 10:00–10:35 และการ์ดแจ้งเตือนวิกฤต
3. คลิกการ์ดแจ้งเตือน — ระบบซูมช่วง 09:45–10:50 ให้เห็นกำลังไฟตกเป็น 0 แล้วกลับมา
4. ดูตารางรายวัน — วันที่ 3 มี 8 ตัวอย่างผิดปกติ แต่ coverage ยัง 100%
5. เลื่อนลงไปส่วน **คุณภาพข้อมูล** — อธิบายปัญหา 1 แถวซ้ำ, 6 ตัวอย่างขาด, 1 ค่าติดลบ
6. เปิด API ตรง ๆ (`/devices/INV-01/daily-energy`) และรัน `docker compose exec app node src/import.js` ซ้ำเพื่อโชว์ idempotency

---

## 13. สมมติฐาน

- ข้อมูลทุกอุปกรณ์ใช้ timezone เดียวกัน (`+07:00`) และบันทึกทุก 5 นาที
- `energy_total_kwh` คือมิเตอร์ผลผลิตสะสม (ไม่ใช่ consumption) และเพิ่มขึ้นแบบ monotonic
- ค่า `power_w` ที่รายงาน ณ เวลา `t` เป็นตัวแทนช่วง 5 นาทีก่อนหน้า (right-labeled) — ใช้เป็นเหตุผลประกอบ แต่การคำนวณพลังงานไม่ได้พึ่งสมมติฐานนี้
- ตัวเลข "expected samples" คำนวณจากความยาววันของ timezone ที่กำหนด (288 ตัวอย่าง/วัน)
