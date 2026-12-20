# SmartSchool

Maktab uchun yuz tanish orqali davomat tizimi.

- `camera/`  : Python kamera dasturi (USB/IP/RTSP, eshik va sinf kamerasi, "JSON siz" rejim). Ishga tushirish: `camera/README.md`
- `backend/` : Google Apps Script (`Code.gs`). Ma'lumot Google Sheets'da, rasmlar Google Drive'da. O'rnatish yo'riqnomasi fayl boshida.
- `web/`     : admin sayt (`index.html`). `SCHOOL_API` ga Apps Script `/exec` havolasi yozilgan.
- `docs/`    : Google Sheets tuzilishi namunasi (`SmartSchool_Sheets_namuna_v5.xlsx`).

Maxfiy ma'lumotlar (DEVICE_KEY, kamera paroli, SHEET_ID, FOLDER_ID) repoga yozilmaydi: ular `config.ini` va Apps Script "Script properties" da turadi.
