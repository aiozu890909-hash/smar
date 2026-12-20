#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SmartSchool Camera 2.0  -  tez, ko'p kamerali yuz tanish dasturi ("JSON siz" rejim)

* Har qanday kamera: USB (0,1,..), IP/RTSP, HTTP-MJPEG, video fayl.
* Yengil modellar (YuNet + SFace): dlib/CMake kerak emas, oddiy kompyuterda ham tez.
* Ma'lumot Google Apps Script orqali (DEVICE_KEY bilan) Sheets'ga yoziladi; service_account.json KERAK EMAS.
* Internet uzilsa hodisalar lokal navbatda (outbox.db) saqlanadi va keyin yuboriladi.
* mode = door  : eshik kamerasi (kirish/chiqish hodisalari -> devApply)
  mode = class : sinf kamerasi (darsda kim ko'rindi -> devPresence)
"""
import os
os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS",
                      "rtsp_transport;tcp|fflags;nobuffer|flags;low_delay")
import sys, time, json, uuid, base64, socket, signal, sqlite3, argparse, logging
import threading, configparser, unicodedata, urllib.request
from collections import Counter
import cv2
import numpy as np
import requests

VERSION = "2.0"
HERE = os.path.dirname(os.path.abspath(__file__))
log = logging.getLogger("ss")
HOST = socket.gethostname()
MODEL_URLS = {
    "face_detection_yunet_2023mar.onnx":
        "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
    "face_recognition_sface_2021dec.onnx":
        "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
}
BLUE, RED, AMBER, GRAY = (230, 90, 30), (60, 60, 230), (0, 170, 255), (150, 150, 150)  # BGR


def asc(s):
    return unicodedata.normalize("NFKD", str(s)).encode("ascii", "ignore").decode() or "?"


# --------------------------------------------------------------------------- sozlamalar
class Cfg:
    def __init__(self, path):
        self.cp = configparser.ConfigParser(inline_comment_prefixes=(";", "#"))
        if not self.cp.read(path, encoding="utf-8"):
            sys.exit("Sozlama fayli topilmadi: %s  (config.example.ini dan nusxa oling)" % path)

    def get(self, sec, key, default=None, cast=str):
        v = os.environ.get("SS_" + key.upper()) if sec == "server" else None
        if v is None and self.cp.has_option(sec, key):
            v = self.cp.get(sec, key)
        if v is None or str(v).strip() == "":
            return default
        v = str(v).strip()
        if cast is bool:
            return v.lower() in ("1", "true", "yes", "ha", "on")
        return cast(v)

    def cameras(self):
        return [s for s in self.cp.sections() if s.lower().startswith("camera")]


def ensure_models(folder):
    os.makedirs(folder, exist_ok=True)
    paths = {}
    for name, url in MODEL_URLS.items():
        p = os.path.join(folder, name)
        if not os.path.exists(p) or os.path.getsize(p) < 100_000:
            log.info("Model yuklanmoqda: %s (faqat birinchi marta)", name)
            try:
                urllib.request.urlretrieve(url, p + ".part")
                os.replace(p + ".part", p)
            except Exception as e:
                sys.exit("Modelni yuklab bo'lmadi (%s).\nQo'lda yuklab 'models' papkasiga qo'ying:\n  %s" % (e, url))
        paths[name] = p
    return paths["face_detection_yunet_2023mar.onnx"], paths["face_recognition_sface_2021dec.onnx"]


# --------------------------------------------------------------------------- server aloqasi
class ServerError(Exception):
    pass


class Server:
    def __init__(self, url, key):
        self.url, self.key, self.s = url, key, requests.Session()

    def call(self, action, **kw):
        r = self.s.post(self.url, data=json.dumps(dict(kw, action=action, key=self.key)),
                        headers={"Content-Type": "text/plain;charset=utf-8"}, timeout=40)
        r.raise_for_status()
        d = r.json()
        if not d.get("ok"):
            raise ServerError(str(d.get("error", "xato")))
        return d


class Outbox:
    """Lokal navbat: internet bo'lmasa ham hodisa yo'qolmaydi."""

    def __init__(self, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.lk = threading.Lock()
        self.db.execute("create table if not exists q(id integer primary key autoincrement, eid text unique,"
                        " action text, body text, tries integer default 0, ts real)")
        self.db.execute("create table if not exists failed(id integer primary key autoincrement,"
                        " action text, body text, err text, ts real)")
        self.db.commit()

    def put(self, action, body):
        with self.lk:
            try:
                self.db.execute("insert into q(eid,action,body,ts) values(?,?,?,?)",
                                (body["eventId"], action, json.dumps(body), time.time()))
                self.db.commit()
            except sqlite3.IntegrityError:
                pass

    def batch(self, n=20):
        with self.lk:
            return self.db.execute("select id,action,body from q order by id limit ?", (n,)).fetchall()

    def done(self, i):
        with self.lk:
            self.db.execute("delete from q where id=?", (i,)); self.db.commit()

    def fail(self, i, err):  # 5 marta server xato bersa, navbatni to'sib qo'ymaslik uchun chetga olinadi
        with self.lk:
            self.db.execute("update q set tries=tries+1 where id=?", (i,))
            row = self.db.execute("select action,body,tries from q where id=?", (i,)).fetchone()
            if row and row[2] >= 5:
                self.db.execute("insert into failed(action,body,err,ts) values(?,?,?,?)",
                                (row[0], row[1], err, time.time()))
                self.db.execute("delete from q where id=?", (i,))
            self.db.commit()

    def size(self):
        with self.lk:
            return self.db.execute("select count(*) from q").fetchone()[0]


def sender_loop(server, outbox, workers, stop):
    last_hb, delay = 0.0, 2.0
    while not stop.is_set():
        rows = outbox.batch()
        if not rows:
            stop.wait(1.0)
        for rid, action, body in rows:
            try:
                server.call(action, **json.loads(body))
                outbox.done(rid); delay = 2.0
            except ServerError as e:
                if str(e) == "AUTH":
                    log.error("DEVICE_KEY noto'g'ri yoki eskirgan. config.ini dagi key ni tekshiring.")
                    stop.wait(delay); delay = min(delay * 2, 60); break
                log.warning("Server rad etdi (%s): %s", action, e); outbox.fail(rid, str(e))
            except Exception as e:
                log.warning("Server bilan aloqa yo'q (%s). Navbatda: %d ta", type(e).__name__, outbox.size())
                stop.wait(delay); delay = min(delay * 2, 60); break
        if time.time() - last_hb > 30:
            last_hb = time.time()
            try:
                fps = round(sum(w.det_fps for w in workers) / max(1, len(workers)), 1)
                server.call("devHeartbeat", fps=fps, cam=", ".join(w.cname for w in workers), host=HOST)
            except Exception:
                pass


# --------------------------------------------------------------------------- yuz modeli
class Engine:
    """Har oqim uchun alohida nusxa (thread-safe emas)."""

    def __init__(self, det_path, rec_path, score, use_gpu=False):
        be, tg = (cv2.dnn.DNN_BACKEND_CUDA, cv2.dnn.DNN_TARGET_CUDA) if use_gpu else (0, 0)
        try:
            self.det = cv2.FaceDetectorYN.create(det_path, "", (320, 320), score, 0.3, 1000, be, tg)
            self.rec = cv2.FaceRecognizerSF.create(rec_path, "", be, tg)
        except Exception:
            if not use_gpu:
                raise
            log.warning("GPU (CUDA) ishlamadi, CPU ishlatiladi")
            self.det = cv2.FaceDetectorYN.create(det_path, "", (320, 320), score, 0.3, 1000)
            self.rec = cv2.FaceRecognizerSF.create(rec_path, "")

    def detect(self, img):
        h, w = img.shape[:2]
        self.det.setInputSize((w, h))
        _, f = self.det.detect(img)
        return [] if f is None else f

    def embed(self, img, row):
        v = self.rec.feature(self.rec.alignCrop(img, row)).flatten().astype(np.float32)
        return v / (np.linalg.norm(v) + 1e-9)


class FaceDB:
    def __init__(self):
        self.state = ([], np.zeros((0, 128), np.float32), {})  # ids, matritsa, info

    def match(self, v, th, margin):
        ids, M, _ = self.state
        if not ids:
            return None, 0.0, 0.0
        sims = M @ v
        i = int(np.argmax(sims)); best = float(sims[i])
        second = float(np.partition(sims, -2)[-2]) if len(sims) > 1 else -1.0
        if best >= th and best - second >= margin:
            return ids[i], best, second
        return None, best, second


def embed_photo(server, eng, pid):
    d = server.call("devPhoto", photoId=pid)["data"]
    img = cv2.imdecode(np.frombuffer(base64.b64decode(d), np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        return None
    m = max(img.shape[:2])
    if m > 1280:
        k = 1280 / m; img = cv2.resize(img, None, fx=k, fy=k, interpolation=cv2.INTER_AREA)
    faces = eng.detect(img)
    if len(faces) == 0:
        return None
    f = max(faces, key=lambda r: r[2] * r[3])
    return eng.embed(img, f.astype(np.float32))


def sync_loop(server, db, models, cfg_p, folder, interval, stop):
    os.makedirs(folder, exist_ok=True)
    npz, js = os.path.join(folder, "faces.npz"), os.path.join(folder, "students.json")
    cache, students = {}, []
    if os.path.exists(npz) and os.path.exists(js):          # oflayn ishga tushish uchun
        try:
            z = np.load(npz, allow_pickle=False)
            cache = dict(zip([str(x) for x in z["pids"]], list(z["vecs"])))
            students = json.load(open(js, encoding="utf-8"))
        except Exception:
            cache, students = {}, []

    def publish(lst):
        ids, vecs, info = [], [], {}
        for st in lst:
            v = cache.get(str(st.get("photoId")))
            if v is None:
                continue
            sid = str(st["id"]); ids.append(sid); vecs.append(v)
            info[sid] = {"name": "%s %s" % (st.get("ism", ""), st.get("familiya", "")), "sinf": st.get("sinf", "")}
        db.state = (ids, np.array(vecs, np.float32).reshape(-1, 128), info)
        return len(ids)

    if students:
        log.info("Lokal keshdan %d ta yuz yuklandi", publish(students))
    eng = None
    while not stop.is_set():
        try:
            lst = server.call("devStudents")["students"]
            for st in lst:
                pid = str(st.get("photoId"))
                if pid in cache:
                    continue
                eng = eng or Engine(models[0], models[1], cfg_p["score"])
                v = embed_photo(server, eng, pid)
                if v is None:
                    log.warning("Rasmda yuz topilmadi: %s %s (ID %s)", st.get("ism"), st.get("familiya"), st.get("id"))
                    continue
                cache[pid] = v
            keep = {str(s.get("photoId")) for s in lst}
            cache = {k: v for k, v in cache.items() if k in keep}
            students = lst
            n = publish(lst)
            log.info("Yuzlar bazasi yangilandi: %d / %d ta o'quvchi", n, len(lst))
            np.savez(npz, pids=np.array(list(cache.keys())), vecs=np.array(list(cache.values()), np.float32).reshape(-1, 128))
            json.dump(lst, open(js, "w", encoding="utf-8"), ensure_ascii=False)
        except Exception as e:
            log.warning("O'quvchilarni yangilab bo'lmadi: %s", e)
        stop.wait(interval)


# --------------------------------------------------------------------------- kamera oqimi
class Capture(threading.Thread):
    """Alohida oqimda doim eng so'nggi kadrni oladi: AI sekin bo'lsa ham navbat to'planmaydi."""

    def __init__(self, cname, source, size, stop):
        super().__init__(daemon=True)
        self.cname, self.size, self.stop = cname, size, stop
        s = str(source).strip()
        self.src = int(s) if s.isdigit() else s
        self.is_url = isinstance(self.src, str) and s.lower().startswith(("rtsp://", "rtmp://", "http://", "https://"))
        self.is_file = isinstance(self.src, str) and not self.is_url and os.path.exists(s)
        self.lock = threading.Lock(); self.frame = None; self.seq = 0; self.fps = 0.0

    def latest(self):
        with self.lock:
            return self.frame, self.seq

    def _open(self):
        try:
            if isinstance(self.src, int):
                cap = cv2.VideoCapture(self.src, cv2.CAP_DSHOW) if os.name == "nt" else cv2.VideoCapture(self.src)
                if not cap.isOpened():
                    cap.release(); cap = cv2.VideoCapture(self.src)
                cap.set(cv2.CAP_PROP_FOURCC, cv2.VideoWriter_fourcc(*"MJPG"))  # USB uchun FPS ni keskin oshiradi
                if self.size:
                    cap.set(cv2.CAP_PROP_FRAME_WIDTH, self.size[0]); cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self.size[1])
                cap.set(cv2.CAP_PROP_FPS, 30)
            elif self.is_url:
                cap = cv2.VideoCapture(self.src, cv2.CAP_FFMPEG)
            else:
                cap = cv2.VideoCapture(self.src)
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
            return cap
        except Exception:
            return None

    def run(self):
        delay = 1.0
        while not self.stop.is_set():
            cap = self._open()
            if cap is None or not cap.isOpened():
                log.warning("[%s] kamera ochilmadi. %d s dan keyin qayta uriniladi", self.cname, delay)
                self.stop.wait(delay); delay = min(delay * 2, 30); continue
            delay = 1.0; fails = 0; n = 0; t0 = time.time()
            period = 1.0 / (cap.get(cv2.CAP_PROP_FPS) or 25) if self.is_file else None
            log.info("[%s] kamera ulandi: %dx%d", self.cname, cap.get(cv2.CAP_PROP_FRAME_WIDTH), cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
            while not self.stop.is_set():
                tr = time.time()
                ok, fr = cap.read()
                if not ok:
                    if self.is_file:
                        cap.set(cv2.CAP_PROP_POS_FRAMES, 0); continue
                    fails += 1
                    if fails >= 30:
                        break
                    time.sleep(0.05); continue
                fails = 0
                with self.lock:
                    self.frame = fr; self.seq += 1
                n += 1; now = time.time()
                if now - t0 >= 2:
                    self.fps = n / (now - t0); n = 0; t0 = now
                if period:
                    time.sleep(max(0.0, period - (time.time() - tr)))
            cap.release()
            if not self.stop.is_set():
                log.warning("[%s] kamera uzildi, qayta ulanmoqda...", self.cname)


def iou(a, b):
    ax, ay, aw, ah = a[:4]; bx, by, bw, bh = b[:4]
    iw = min(ax + aw, bx + bw) - max(ax, bx); ih = min(ay + ah, by + bh) - max(ay, by)
    if iw <= 0 or ih <= 0:
        return 0.0
    i = iw * ih
    return float(i / (aw * ah + bw * bh - i))


class Track:
    _n = 0

    def __init__(self, row, now):
        Track._n += 1
        self.id, self.row, self.last = Track._n, row, now
        self.votes, self.n, self.sid, self.sim = Counter(), 0, None, 0.0
        self.state, self.next, self.bad, self.small = "new", 0.0, 0, False


class CamWorker(threading.Thread):
    def __init__(self, cname, cap, mode, dir_, room, p, models, db, outbox, stop):
        super().__init__(daemon=True)
        self.cname, self.cap, self.mode, self.dir, self.room = cname, cap, mode, dir_, room
        self.p, self.models, self.db, self.out, self.stop = p, models, db, outbox, stop
        self.overlay, self.det_fps, self.tracks = [], 0.0, []
        self.last_emit, self.last_unk, self.window, self.win_t = {}, 0.0, set(), time.time()

    def run(self):
        try:
            eng = Engine(self.models[0], self.models[1], self.p["score"], self.p["use_gpu"])
        except Exception:
            log.exception("[%s] model ochilmadi", self.cname); return
        seen, n, t_fps, min_dt = -1, 0, time.time(), 1.0 / max(1.0, self.p["max_fps"])
        while not self.stop.is_set():
            fr, seq = self.cap.latest()
            if fr is None or seq == seen:
                time.sleep(0.004); continue
            seen = seq; t0 = time.time()
            try:
                self.step(eng, fr, t0)
            except Exception:
                log.exception("[%s] kadrni qayta ishlashda xato", self.cname); time.sleep(0.5)
            n += 1; now = time.time()
            if now - t_fps >= 2:
                self.det_fps = n / (now - t_fps); n = 0; t_fps = now
            time.sleep(max(0.0, min_dt - (time.time() - t0)))

    def step(self, eng, fr, now):
        p = self.p
        H, W = fr.shape[:2]
        sc = min(1.0, p["det_width"] / W)
        small = cv2.resize(fr, (int(W * sc), int(H * sc)), interpolation=cv2.INTER_AREA) if sc < 1 else fr
        rows = []
        for f in eng.detect(small):
            r = f.astype(np.float32).copy(); r[:14] /= sc; rows.append(r)
        # --- kuzatuv (tracker): bir yuz uchun tanishni har kadrda takrorlamaymiz => asosiy tezlik shundan
        T, pairs = self.tracks, []
        for ti, t in enumerate(T):
            for di, r in enumerate(rows):
                v = iou(t.row, r)
                if v > 0.2:
                    pairs.append((v, ti, di))
        pairs.sort(reverse=True)
        ut, ud = set(), set()
        for v, ti, di in pairs:
            if ti in ut or di in ud:
                continue
            ut.add(ti); ud.add(di); T[ti].row = rows[di]; T[ti].last = now
        for di, r in enumerate(rows):
            if di not in ud:
                T.append(Track(r, now))
        T = self.tracks = [t for t in T if now - t.last < 1.0]
        vis = [t for t in T if t.last == now]
        cand = []
        for t in vis:
            t.small = t.row[2] < p["min_face"]
            if not t.small and (t.state == "new" or now >= t.next):
                cand.append(t)
        cand.sort(key=lambda t: (t.state != "new", t.next))
        for t in cand[:p["max_embeds"]]:
            self.recognize(eng, fr, t, now)
        info = self.db.state[2]
        ov = []
        for t in vis:
            x, y, w, h = [int(v) for v in t.row[:4]]
            if t.small:
                ov.append((x, y, w, h, "", GRAY))
            elif t.state == "ok":
                ov.append((x, y, w, h, "%s %.2f" % (asc(info.get(t.sid, {}).get("name", t.sid)), t.sim), BLUE))
                if self.mode == "class":
                    self.window.add(t.sid)
            elif t.state == "unk":
                ov.append((x, y, w, h, "Unknown", RED))
            else:
                ov.append((x, y, w, h, "...", AMBER))
        self.overlay = ov
        if self.mode == "class" and now - self.win_t >= p["presence_sec"]:
            if self.window:
                self.out.put("devPresence", {"eventId": "%s-%s-%d" % (HOST, self.cname, int(now * 1000)),
                                             "room": self.room, "cam": self.cname, "ts": int(now * 1000),
                                             "ids": sorted(self.window)})
            self.window = set(); self.win_t = now

    def recognize(self, eng, fr, t, now):
        p = self.p
        sid, sim, _ = self.db.match(eng.embed(fr, t.row), p["match"], p["margin"])
        if t.state == "ok":                       # tasdiqlangan yuzni vaqti-vaqti bilan qayta tekshiramiz
            if sid == t.sid:
                t.bad = 0; t.sim = sim; t.next = now + p["recheck"]
            else:
                t.bad += 1; t.next = now + 1.0
                if t.bad >= 3:
                    t.state, t.votes, t.sid, t.n, t.bad = "new", Counter(), None, 0, 0
            return
        if t.state == "unk":
            if sid:
                t.state, t.n = "new", 0; t.votes[sid] += 1
            else:
                t.next = now + 3.0
            return
        t.n += 1
        if sid:
            t.votes[sid] += 1
        top = t.votes.most_common(1)
        if top and top[0][1] >= p["confirm"]:
            t.sid, t.sim, t.state, t.next = top[0][0], sim, "ok", now + p["recheck"]
            self.confirmed(t, now)
        elif t.n >= p["unk_after"] and not t.votes:
            t.state, t.next = "unk", now + 3.0
            self.unknown(t, fr, now)
        elif t.n >= p["unk_after"] * 2:
            t.votes, t.n = Counter(), 0

    def _eid(self, now):
        return "%s-%d-%s" % (HOST, int(now * 1000), uuid.uuid4().hex[:6])

    def confirmed(self, t, now):
        if self.mode != "door" or now - self.last_emit.get(t.sid, 0) < self.p["cooldown"]:
            return
        self.last_emit[t.sid] = now
        self.out.put("devApply", {"eventId": self._eid(now), "ts": int(now * 1000), "studentId": t.sid,
                                  "dir": self.dir, "cam": self.cname})
        log.info("[%s] %s taniyapti: %s (%.2f)", self.cname, self.dir or "-", self.db.state[2].get(t.sid, {}).get("name", t.sid), t.sim)

    def unknown(self, t, fr, now):
        if self.mode != "door" or now - self.last_unk < 30:
            return
        self.last_unk = now
        self.out.put("devApply", {"eventId": self._eid(now), "ts": int(now * 1000), "studentId": "", "dir": self.dir,
                                  "cam": self.cname, "note": "noma'lum shaxs"})
        if self.p["save_unknown"]:
            x, y, w, h = [int(v) for v in t.row[:4]]
            m = int(w * 0.4); H, W = fr.shape[:2]
            crop = fr[max(0, y - m):min(H, y + h + m), max(0, x - m):min(W, x + w + m)]
            d = os.path.join(HERE, "unknown"); os.makedirs(d, exist_ok=True)
            cv2.imwrite(os.path.join(d, time.strftime("%Y%m%d-%H%M%S-") + asc(self.cname).replace(" ", "_") + ".jpg"), crop)


def purge_unknown(days):
    d = os.path.join(HERE, "unknown")
    if not os.path.isdir(d):
        return
    lim = time.time() - days * 86400
    for f in os.listdir(d):
        fp = os.path.join(d, f)
        try:
            if os.path.getmtime(fp) < lim:
                os.remove(fp)
        except OSError:
            pass


def draw(w, view_w):
    fr, _ = w.cap.latest()
    if fr is None:
        return None
    img = fr.copy(); H, W = img.shape[:2]
    th = max(2, W // 500); fs = max(0.5, W / 1600)
    for x, y, bw, bh, label, col in w.overlay:
        cv2.rectangle(img, (x, y), (x + bw, y + bh), col, th)
        if label:
            (tw, tt), _ = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, fs, th)
            cv2.rectangle(img, (x, y - tt - 10), (x + tw + 8, y), col, -1)
            cv2.putText(img, label, (x + 4, y - 6), cv2.FONT_HERSHEY_SIMPLEX, fs, (255, 255, 255), max(1, th - 1), cv2.LINE_AA)
    cv2.putText(img, "%s | kamera %.0f fps | AI %.0f fps" % (asc(w.cname), w.cap.fps, w.det_fps), (10, int(30 * fs) + 4),
                cv2.FONT_HERSHEY_SIMPLEX, fs, (0, 255, 255), max(1, th - 1), cv2.LINE_AA)
    if W > view_w:
        img = cv2.resize(img, (view_w, int(H * view_w / W)), interpolation=cv2.INTER_AREA)
    return img


def list_cameras():
    print("USB kameralar qidirilmoqda...")
    for i in range(8):
        cap = cv2.VideoCapture(i, cv2.CAP_DSHOW) if os.name == "nt" else cv2.VideoCapture(i)
        ok, fr = cap.read() if cap.isOpened() else (False, None)
        if ok:
            print("  source = %d  ->  %dx%d" % (i, fr.shape[1], fr.shape[0]))
        cap.release()


def main():
    ap = argparse.ArgumentParser(description="SmartSchool Camera " + VERSION)
    ap.add_argument("--config", default=os.path.join(HERE, "config.ini"))
    ap.add_argument("--headless", action="store_true", help="oynasiz ishlash")
    ap.add_argument("--list-cameras", action="store_true", help="USB kameralarni ko'rsatish")
    ap.add_argument("--check", action="store_true", help="serverga ulanishni tekshirish")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    if a.list_cameras:
        return list_cameras()
    cfg = Cfg(a.config)
    url, key = cfg.get("server", "url"), cfg.get("server", "key")
    if not url or not key or "PASTE" in url or "PASTE" in key:
        sys.exit("config.ini da [server] url va key ni to'ldiring (yoki SS_URL / SS_KEY muhit o'zgaruvchisi).")
    server = Server(url, key)
    if a.check:
        try:
            n = len(server.call("devStudents")["students"])
            print("OK: server ishlayapti, o'quvchilar soni:", n)
        except Exception as e:
            print("XATO:", e)
        return
    models = ensure_models(os.path.join(HERE, "models"))
    R = lambda k, d, c=str: cfg.get("recognition", k, d, c)
    base = {"det_width": R("det_width", 640, int), "score": R("score", 0.8, float), "match": R("match", 0.40, float),
            "margin": R("margin", 0.04, float), "confirm": R("confirm", 2, int), "min_face": R("min_face", 40, int),
            "max_embeds": R("max_embeds", 4, int), "use_gpu": R("use_gpu", False, bool), "unk_after": R("unk_after", 6, int),
            "recheck": R("recheck_sec", 5.0, float), "cooldown": R("cooldown_sec", 120.0, float),
            "presence_sec": R("presence_sec", 20.0, float), "save_unknown": R("save_unknown", False, bool),
            "max_fps": R("max_fps", 15.0, float)}
    view_w, show = R("view_width", 960, int), R("show", True, bool) and not a.headless
    stop = threading.Event()
    signal.signal(signal.SIGINT, lambda *x: stop.set())
    db, outbox = FaceDB(), Outbox(os.path.join(HERE, "data", "outbox.db"))
    purge_unknown(R("unknown_keep_days", 7, int))
    cv2.setNumThreads(max(1, (os.cpu_count() or 4) // 2))
    workers = []
    for sec in cfg.cameras():
        C = lambda k, d, c=str: cfg.get(sec, k, base.get(k, d), c)
        p = dict(base, det_width=C("det_width", 640, int), max_fps=C("max_fps", 15.0, float), min_face=C("min_face", 40, int))
        size = cfg.get(sec, "size", "1280x720")
        size = tuple(int(x) for x in size.lower().split("x")) if size else None
        cname = cfg.get(sec, "name", sec)
        cap = Capture(cname, cfg.get(sec, "source", "0"), size, stop)
        w = CamWorker(cname, cap, cfg.get(sec, "mode", "door").lower(), cfg.get(sec, "dir", "").upper(),
                      cfg.get(sec, "room", ""), p, models, db, outbox, stop)
        workers.append(w)
    if not workers:
        sys.exit("config.ini da [camera1] bo'limi yo'q.")
    log.info("SmartSchool Camera %s | kameralar: %d | server: %s", VERSION, len(workers), url[:40] + "...")
    threading.Thread(target=sync_loop, daemon=True, args=(server, db, models, base, os.path.join(HERE, "cache"),
                     cfg.get("server", "sync_sec", 300, int), stop)).start()
    threading.Thread(target=sender_loop, daemon=True, args=(server, outbox, workers, stop)).start()
    for w in workers:
        w.cap.start(); w.start()
    last_log = time.time(); last_purge = time.time()
    try:
        while not stop.is_set():
            if show:
                for w in workers:
                    img = draw(w, view_w)
                    if img is not None:
                        cv2.imshow("SmartSchool - " + asc(w.cname), img)
                k = cv2.waitKey(15) & 0xFF
                if k in (27, ord("q")):
                    stop.set()
            else:
                stop.wait(0.5)
            if time.time() - last_log > 15:
                last_log = time.time()
                log.info("FPS: %s | navbatda: %d", " | ".join("%s kamera %.0f / AI %.0f" % (asc(w.cname), w.cap.fps, w.det_fps) for w in workers), outbox.size())
            if time.time() - last_purge > 3600:
                last_purge = time.time(); purge_unknown(R("unknown_keep_days", 7, int))
    finally:
        stop.set(); time.sleep(0.5); cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
