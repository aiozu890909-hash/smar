# SmartSchool Camera 2.0

Tez, ko'p kamerali yuz tanish dasturi. `service_account.json` kerak emas: ma'lumot Google Apps Script orqali Sheets'ga yoziladi.

## O'rnatish (Windows / Linux)
1. Python 3.9+ o'rnating.
2. `pip install -r requirements.txt`
3. `config.example.ini` ni `config.ini` ga nusxalang, `[server]` dagi `url` va `key` ni yozing.
4. Tekshirish: `python camera.py --check`  (serverga ulanish va o'quvchilar soni)
5. USB kameralarni ko'rish: `python camera.py --list-cameras`
6. Ishga tushirish: `python camera.py` (Windows: `start.bat`, o'zi qayta yoqadi). Chiqish: oynada `q` yoki `Esc`.
Birinchi ishga tushishda ikkita yengil model (~40 MB) internetdan yuklanadi. Keyin `models/` papkasida qoladi.
Serversiz kompyuterda: modellarni oldindan `models/` ga qo'ying (havolalar `camera.py` boshida).

## Kamera turlari (`source`)
- USB: `0`, `1`... | IP kamera: `rtsp://login:parol@IP:554/yo'l` | MJPEG: `http://IP/video` | video fayl yo'li (sinash uchun).
- IP kamerada **sub-stream** (kichik oqim) ni tanlang: tezroq va tanish uchun yetarli.

## Rejimlar
- `mode = door`: eshik. Tanilgan o'quvchi `devApply` bilan yuboriladi (`dir` = IN/OUT).
- `mode = class`: sinf. Har `presence_sec` da ko'ringanlar ro'yxati `devPresence` bilan yuboriladi (`room` kerak).

## Ramka ranglari
Ko'k = tanildi | Sariq = tekshirilmoqda | Qizil = noma'lum | Kulrang = yuz juda kichik.

## Tezlik (FPS) nima uchun oshdi
1. Yengil modellar (YuNet + SFace) dlib o'rniga.
2. Kamera o'qish alohida oqimda, faqat eng so'nggi kadr olinadi (navbat yig'ilmaydi).
3. Yuz kichraytirilgan kadrda aniqlanadi, tanish esa to'liq kadrda.
4. Kuzatuv (tracker): tanilgan yuz har kadrda qayta tanilmaydi, faqat har 5 soniyada tekshiriladi.
5. USB kameralarda MJPG format, RTSP da TCP + nobuffer.
Hali ham sekin bo'lsa: `det_width` ni 480 ga, `max_embeds` ni 2 ga tushiring yoki kameraning sub-streamini oling.

## Serverga so'rovlar (Apps Script)
Mavjud: `devStudents`, `devPhoto`, `devApply`, `devHeartbeat`. Yangi (backendda qo'shiladi): `devPresence` {eventId, room, cam, ts, ids[]}.
Hodisalar `data/outbox.db` navbatida saqlanadi. Server 5 marta rad etsa, `failed` jadvaliga chetga olinadi (navbat to'xtab qolmaydi).
